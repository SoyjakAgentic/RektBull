/**
 * Automatic trading on Aster perps (docs/ASTER.md, "Automatic and copy trading"). The owner's exception to the
 * session-key rule, approved 30 November 2026 (CLAUDE.md).
 *
 * The permission: the user's own wallet approves an Aster key RektBull made for that account alone (ApproveAgent, name
 * "rektbull-auto"; aster/agentKeys.js): perps only, never spot, never withdrawals, locked to RektBull's own outbound
 * address (ASTER_AGENT_IP_WHITELIST, shared by the trade and signing services, so the key is useless from anywhere
 * else), for an hour to 30 days, and revocable at any time (DelAgent, or simply stopping here). Aster enforces the
 * permissions and the IP lock. The key is kept only sealed in the signing service (signer/keystore.js), which alone
 * signs with it, and SENDS every request itself (signer/aster.js): this service never holds the key or a signed request.
 *
 * The user's terms (per trade, per 24 hours, leverage, markets, thin markets, until when), signed by their wallet
 * (public/aster-core.js), are enforced by the signing service on its own reads, not onchain and not by Aster. The page
 * says so, and that the most a user can lose is the margin in their Aster account. This service decides what to send
 * and checks it first too:
 *   - opens only in markets Aster lists now; in deep ones (24-hour volume of at least ASTER_AUTO_MIN_DAY_VOLUME_USD)
 *     unless the user's terms chose thin markets (a market risk, after the page showed its notice);
 *   - a limit order, immediate-or-cancel, priced within ASTER_AUTO_PRICE_BAND_BPS of the mark price, and refused when
 *     the mark and the index disagree by more;
 *   - isolated margin, at most ASTER_AUTO_MAX_LEVERAGE (and the user's own cap);
 *   - the relay's rules (relay.check, { auto: true }, applied by the signing service): no transfer or withdrawal is
 *     ever signed, and the fee is RektBull's builder only, at its own rate on orders the user queued, and on trades
 *     RektBull decides (copy trading) ASTER_AUTO_FEE_RATE to open and ASTER_AUTO_PROFIT_CLOSE_FEE_RATE to close at a
 *     profit, nothing at a loss.
 * Every signature is written first by the signing service to its own records (signer.aster_signatures), which the daily
 * check matches against KMS's audit log. One trade service sends at a time.
 */
const crypto = require('crypto');
const db = require('../config/db');
const { fixed } = require('../lib/sqlText'); // a piece of SQL the code picks, only from a fixed list
const env = require('../config/env');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const stops = require('../admin/stops');
const services = require('../admin/services');
const aster = require('../providers/aster');
const markets = require('./markets');
const relay = require('./relay');
const keys = require('./agentKeys');
const signerClient = require('../signer/client');
const asterTerms = require('../signer/asterTerms');
const A = require('../../public/aster-core.js');
const liqStop = require('../lib/liqStop');

const DAY = 86400000;
const MIN_ORDER_USD = 5;
const STALE_MS = 2 * 60 * 1000;
const LOCK_ID = 727032; // one trader at a time (each lock's number is its own: test/advisoryLocks.test.js)
const ACCOUNT_LOCK_ID = 727046; // with the account's id: one queue at a time per account, so two can't both pass the 24-hour check
const RECONCILE_AFTER_MS = 2 * 60 * 1000;
const NEVER_PLACED_MS = 15 * 60 * 1000; // Aster still has no such order this long after: it was never placed
const COPY_CLOSE_WAIT_MS = 30 * 60 * 1000; // a copy's close keeps trying this long (the price is read again each time)
const COPY_CLOSE_TRIES = 5; // closes sent for one copy, before the rest is left to the user
const EXITS_RETRY_AFTER_MS = 60 * 1000; // an open's missing exits (or a close's leftover ones) are tried again after this
const EXITS_GIVE_UP_MS = 30 * 60 * 1000; // ...for this long, then left to the user (who is told)
const EXITS_PENDING = 'Its stop-loss or take-profit isn\'t placed yet: RektBull is placing it, and says so here if it can\'t.';
const EXIT_NAME = { STOP_MARKET: 'stop-loss', TAKE_PROFIT_MARKET: 'take-profit' };
const exitNames = types => types.map(x => EXIT_NAME[x]).join(' and ');
// The exits an open asked for, by Aster's order type.
const exitTypes = intent => [...(intent.stop_loss_pct ? ['STOP_MARKET'] : []), ...(intent.take_profit_pct ? ['TAKE_PROFIT_MARKET'] : [])];
// Those its results don't show placed (an answer from Aster with an order id, or one read back as placed).
const missingExits = (intent, results) => exitTypes(intent).filter(type => !(Array.isArray(results) ? results : []).some(x => x.exit === type && x.orderId && !x.not_placed));
/*
 * What the user is told about a closed position's leftover exits: a copy's close, or a close the user asked for directly
 * that closed the whole position (its automatic opens' exits; direct closes).
 */
const closedLead = r => (r.close_of ? 'The copy was closed, but its stop-loss or take-profit' : `Your ${r.symbol} position was closed, but a stop-loss or take-profit RektBull placed on it`);
const couldClose = r => (r.close_of ? `part of your own ${r.symbol} position` : `part of a ${r.symbol} position you open later`);
const cantCancel = r => `${closedLead(r)} couldn't be cancelled: cancel it on the Aster page, or it could close ${couldClose(r)}.`;
const cancelLeftWarning = r => `${cantCancel(r)} RektBull keeps trying for ${EXITS_GIVE_UP_MS / 60000} minutes.`;
const exitsGone = r => (r.close_of ? 'The copy was closed, and its stop-loss and take-profit are no longer resting.'
  : `Your ${r.symbol} position was closed, and the stop-loss and take-profit RektBull placed on it are no longer resting.`);
const cancelledLate = r => (r.close_of ? 'The copy was closed, and its stop-loss and take-profit were cancelled after a delay.'
  : `Your ${r.symbol} position was closed, and the stop-loss and take-profit RektBull placed on it were cancelled after a delay.`);
const DIRECT_SWEEP_OPENS = 50; // a direct full close reads back the exits of at most this many automatic opens it closed
// A sweep (its reads of the exits it may cancel, and its cancels) starts no request after this long in one go, and a
// pass's recovery (restoreExits) takes on no row after RECOVERY_MS, with its sweeps held to that too: what's left waits
// for the next pass, which skips what's done (checked or cancelled). So recovery never holds the sender's lock long
// enough for a close queued behind it to go stale (#268 review); a request under way runs to its own timeout.
const SWEEP_MS = 20 * 1000;
const RECOVERY_MS = 30 * 1000;
// An order whose answer was lost counts at its full amount until Aster says what filled (audit B, finding 4).
const COUNTED = `('queued', 'sending', 'done', 'unknown')`;
const SENT = `('sending', 'done', 'unknown')`; // what's counted once an open is on its way
// An IOC order's final states, in which executedQty and avgPrice are what filled (newOrderRespType=RESULT).
const SETTLED = new Set(['FILLED', 'PARTIALLY_FILLED', 'EXPIRED', 'CANCELED', 'REJECTED']);

class AutoRefused extends Error {
  constructor(message, status = 422, code = 'auto_refused', extra = null) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const no = (m, status, code, extra) => { throw new AutoRefused(m, status, code, extra); };
const walletChange = require('../auth/walletChange');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"
const pctOf = rate => `${Number(rate) * 100}%`;

/* ── the grant's own key, through the signing service ── */

/** Aster's refusal, as the signing service passes it on (nothing was placed): an AsterError, as Aster's own would be. */
const asAster = err => new aster.AsterError(err.message, err.aster?.status || 400, err.aster?.code ?? null);

/**
 * Has the signing service check one request for the grant's account, sign it with the grant's key and send it to Aster
 * (signer/aster.js): Aster's answer, or its refusal as an AsterError (nothing placed). Any other refusal by the signing
 * service is an AutoRefused: nothing was sent. No answer at all (the signing service down, or Aster not answering it)
 * throws something else: what it did isn't known. With `before` (an opening passes its hold's alive()), it's two steps
 * (#247 review): the signing service checks and signs the open and holds it, unsent; then `before` runs, and only if the
 * hold is still alive is that same signed open sent (else it's dropped, and by send_by it's dropped anyway). So a hold
 * lost while the signing service checked, and so maybe a revoke gone through, sends nothing (#216 review). A key the
 * signing service finds shredded ends the grant.
 */
const SEND_BY_MS = 15000;
// A stop-loss's or take-profit's own client order id, from the open's: the signing service records it before sending, so
// an exit Aster took can be found and cancelled by it even if its answer was lost (34 characters; Aster allows 36).
// A retry by the next passes (restoreExits) gets the attempt's number after the prefix (35 characters): the signing service
// signs each client order id once, so one Aster never took is sent again under a new id, and every id tried is read back
// first, so one it did take is never sent twice (AS2-1).
const exitCid = (intentId, type, attempt = 0) => `${type === 'STOP_MARKET' ? 'sl' : 'tp'}${attempt ? attempt : ''}${String(intentId).replace(/-/g, '')}`;
const EXIT_ATTEMPTS = 9;
// How an exit recorded on the open is named to Aster: by Aster's order id once it answered, else by its client order id.
const exitRef = x => (x.orderId ? { orderId: String(x.orderId) } : { origClientOrderId: String(x.clientOrderId) });
const exitName = ref => ref.orderId || ref.origClientOrderId;
const hasExitRef = r => r.exit && (r.orderId || r.clientOrderId);
// Read an exit back: one Aster says doesn't exist (-2013: it was never placed) is none.
async function exitState(g, symbol, ref, purpose) {
  try {
    return await call(g, 'queryOrder', { symbol, ...ref }, purpose);
  } catch (err) {
    if (err.asterCode === -2013) return { status: 'NONE' };
    throw err;
  }
}

/**
 * The exits recorded on an open, each read from Aster once: one recorded under its client order id and, read back, again
 * under Aster's order id is the same order, counted once (#264 review). [{ ref, st }]; a read that fails throws.
 */
/** Recovery out of its pass's time (#268 review 3): nothing more is started, and the rest waits for the next pass. */
class OutOfTime extends Error {
  constructor() { super('out of time for this pass'); this.beforeSend = true; }
}
const beat = stopAt => { if (Date.now() > stopAt) throw new OutOfTime(); };

async function readExits(g, symbol, results, purpose, { stopAt = Infinity } = {}) {
  const out = [];
  const byId = new Map();
  const byName = new Map(); // one id recorded twice (its attempt, then its error) is read once
  for (const x of (Array.isArray(results) ? results : []).filter(hasExitRef)) {
    const ref = exitRef(x);
    if (byName.has(exitName(ref))) { if (inFlight(x, byName.get(exitName(ref)).st)) byName.get(exitName(ref)).fresh = true; continue; }
    beat(stopAt); // checked before each read, not only before the first (#268 review 3)
    const st = await exitState(g, symbol, ref, purpose);
    const id = st?.orderId !== undefined && st?.orderId !== null ? String(st.orderId) : null;
    // The same order read again: its later read kept, which shows at least as much of it filled (#264 review).
    if (id && byId.has(id)) { const e = byId.get(id); if (Number(st.executedQty) >= Number(e.st?.executedQty || 0)) e.st = st; continue; }
    const e = { ref, st, fresh: inFlight(x, st) };
    byName.set(exitName(ref), e);
    if (id) byId.set(id, e);
    out.push(e);
  }
  return out;
}

/**
 * A retry's exit that Aster doesn't show yet, recorded less than ATTEMPT_SETTLE_MS ago: the signing service may still send
 * it (it sends within 15 seconds of getting it, never after send_by), so a close cancels it all the same, and keeps
 * cancelling it until that time has passed, rather than taking it for one never sent (#264 review).
 */
const ATTEMPT_SETTLE_MS = 2 * 60 * 1000;
const inFlight = (x, st) => !!x?.attempt && Date.now() - Number(x.at || 0) < ATTEMPT_SETTLE_MS && (!st || st.status === 'NONE');
/** The names (exitName) of an open's retry exits that may still be in flight. */
const freshNames = results => new Set((Array.isArray(results) ? results : []).filter(x => hasExitRef(x) && inFlight(x, null)).map(x => exitName(exitRef(x))));

async function call(g, action, params, purpose, { before, last } = {}) {
  const key = await keys.keyFor(g, { read: relay.ACTIONS[action]?.kind === 'read' }).catch(err => { if (err instanceof keys.KeyRefused) no(err.message, err.status, err.code); throw err; });
  // The grant's terms as they are now: new terms are written to the grant before they're sent to the signing service,
  // so a request checked against older ones is refused there (terms_not_current), never signed under them.
  const { rows: [t] } = await db.query(`SELECT (terms->>'issuedAt')::bigint AS issued_at FROM aster_auto_grants WHERE id = $1`, [g.id]);
  try {
    // send_by: the signing service sends nothing to Aster after this, well inside the 30 seconds this waits for it, so
    // once this stops waiting (and lets go of the grant and follow it holds) nothing more is sent (signer/aster.js).
    const asked = {
      action, params, account: g.wallet, agent: g.agent_address, key_id: key.key_id, terms_issued_at: t ? Number(t.issued_at) : null, purpose: String(purpose).slice(0, 80),
      send_by: Date.now() + SEND_BY_MS,
    };
    // last: a one-step request's check of its hold, after the key and terms reads, just before it's handed to the
    // signing service, so a hold lost while those were read sends nothing (#264 review 7).
    if (!before) { if (last) await last(); return (await signerClient.asterSend(asked)).answer; }
    const { held } = await signerClient.asterSend({ ...asked, hold: true });
    try {
      await before();
    } catch (err) {
      // The hold is gone: the signed open is dropped (if this can't reach the signing service, its time runs out there).
      await signerClient.asterSendHeld({ held, go: false }).catch(e => logger.warn('held Aster open not dropped: its time runs out', { error: e.message }));
      throw err;
    }
    return (await signerClient.asterSendHeld({ held, go: true })).answer;
  } catch (err) {
    if (!(err instanceof signerClient.SignerRefused)) throw err;
    if (err.code === 'aster_refused') throw asAster(err);
    if (err.code === 'agent_key_disabled') await endGrant(g, 'RektBull\'s signing service no longer holds this grant\'s key');
    no(`RektBull's signing service refused it: ${err.message}`, err.status, err.code, err.checks?.length ? { checks: err.checks } : null);
  }
}

async function endGrant(g, why) {
  await db.query(`UPDATE aster_auto_grants SET status = 'revoked', ended_at = now() WHERE id = $1 AND status = 'active'`, [g.id]);
  await db.query(`UPDATE aster_auto_intents SET status = 'cancelled', error = $2, finished_at = now() WHERE grant_id = $1 AND status = 'queued'`, [g.id, `Cancelled: ${why}. Nothing was sent.`]);
  logger.warn('automatic Aster grant ended', { grant: g.id, why });
}

/** The user's open position in symbol (or null), read with the grant's key. */
async function positionOf(g, symbol, purpose) {
  const list = await call(g, 'positions', { symbol }, purpose);
  const p = (Array.isArray(list) ? list : []).find(x => x.symbol === symbol && Number(x.positionAmt) !== 0);
  return p || null;
}
/** The most-per-fill rate the user approved for RektBull's builder (0 when none). */
async function approvedRate(g, purpose) {
  const b = relay.builder();
  if (!b) return 0;
  const list = await call(g, 'builders', {}, purpose);
  const mine = (Array.isArray(list) ? list : list ? [list] : []).find(x => String(x.builderAddress).toLowerCase() === b.address);
  return mine ? Number(mine.maxFeeRate) : 0;
}

/* ── what's on ── */

function whyOff() {
  if (!env.asterEnabled) return 'Aster perps are switched off on this server (ASTER_ENABLED).';
  if (!env.asterAutoEnabled) return 'Automatic trading on Aster isn\'t switched on yet (ASTER_AUTO_ENABLED).';
  if (!env.asterAgentIpWhitelist) return 'RektBull\'s Aster keys are approved only locked to RektBull\'s own outbound address, and it isn\'t set (ASTER_AGENT_IP_WHITELIST).';
  const noKeys = keys.whyNoKeys();
  if (noKeys) return noKeys;
  return null;
}

function status() {
  const off = whyOff();
  const b = relay.builder();
  const r = relay.decidedRates();
  return {
    enabled: !off, why_off: off,
    agent_name: A.AUTO_AGENT_NAME, ip_whitelist: env.asterAgentIpWhitelist || null, max_days: A.MAX_AUTO_DAYS,
    agent_key: 'Each approval names a key RektBull makes for your account alone, free. Only RektBull\'s signing service can use it, and it is destroyed when automatic trading ends.',
    terms: { domain: A.TERMS_DOMAIN_NAME, venue: A.TERMS_VENUE, min_trade_usd: MIN_ORDER_USD },
    fee: b ? { builder: b.address, own_orders_rate: b.rate, decided: { open_rate: r.open, profit_close_rate: r.profitClose, loss_close_rate: '0' }, approve_rate: r.profitClose } : null,
    max_leverage: env.asterAutoMaxLeverage, price_band_pct: env.asterAutoPriceBandBps / 100, min_day_volume_usd: env.asterAutoMinDayVolumeUsd,
    opt_ins: optIns(),
    enforced_by_aster: `Your account's RektBull key can trade perps for your account and can never withdraw or trade spot. Aster accepts it only from RektBull's own outbound address (${env.asterAgentIpWhitelist || 'not set'}), and it ends when you revoke it or at the expiry you signed.`,
    enforced_by_rektbull: 'The terms your wallet signs: your per-trade and 24-hour amounts, the leverage cap, the markets, deep markets only (unless you choose thin markets), until when; and always isolated margin and prices within a small band of the mark price. These are checked by RektBull\'s signing service before it signs, not onchain and not by Aster.',
    most_you_can_lose: `The margin in your Aster account. Keep there only what you are willing to let RektBull's key trade. ${RISK_LINE}`,
  };
}

/**
 * Market risks a user may opt into (docs/ASTER.md, "Market risks you opt into"), each with the notice the page shows
 * before they can. Everything else checked before an order is signed is a protection, never waived.
 */
function optIns() {
  return {
    thin: {
      label: 'Thin markets',
      notice: `Markets that trade less than $${env.asterAutoMinDayVolumeUsd.toLocaleString('en-US')} in 24 hours. Few orders rest near the price, so a few trades can move it a long way: an order may fill only in part, an exit may cost much more than you expect or not fill at all, and a stop-loss can fill far past its price. Every order RektBull sends is still immediate-or-cancel within ${env.asterAutoPriceBandBps / 100}% of Aster's mark price, sent only while the mark and the index agree. A stop-loss or take-profit is different: once its trigger price is reached, Aster fills it at market, with no price band and no check of the mark and the index.`,
    },
  };
}

const SYMBOL = /^[A-Z0-9]{2,20}$/;

/**
 * Checks the terms the user's wallet signed for their grant's key (public/aster-core.js): signed by their own wallet
 * just now, for this key, ending no later than the key's approval. Returns { v (as signed), limits (as
 * aster_auto_grants keeps them) }.
 */
function checkTerms(account, body, { agent, until }) {
  if (!body) no('Automatic trading needs your terms, signed by your wallet: the limits and the market risks you choose. Reload the Aster page and sign them.', 400, 'no_terms');
  let v;
  try {
    v = asterTerms.verify(body, { account: account.wallet, agent, fresh: true });
  } catch (err) {
    if (err instanceof asterTerms.TermsRefused) no(err.message, err.status, err.code);
    throw err;
  }
  if (v.terms.validUntil > Number(until) + 60000) no('Your terms run past the key\'s approval. Sign them again with the same end.', 422, 'bad_terms');
  const limits = { max_trade_usd: v.terms.maxTradeUsd, max_day_usd: v.terms.maxDayUsd, max_leverage: v.terms.maxLeverage, markets: v.markets, opt_ins: v.thin ? ['thin'] : [] };
  return { v, limits };
}
/** The terms a grant records, as signed. */
const termsOf = g => (g?.terms ? (typeof g.terms === 'string' ? JSON.parse(g.terms) : g.terms) : null);

const presentGrant = g => g && ({
  id: g.id, status: g.status, agent_address: g.agent_address, ip_whitelist: g.ip_whitelist, valid_until: g.valid_until,
  max_trade_usd: Number(g.max_trade_usd), max_day_usd: Number(g.max_day_usd), max_leverage: g.max_leverage, markets: g.markets, opt_ins: g.opt_ins || [], country: g.country || null,
  terms: termsOf(g) ? asterTerms.present(termsOf(g)) : null, terms_delivered: Boolean(g.terms_delivered_at),
  created_at: g.created_at, ended_at: g.ended_at,
});
const presentIntent = r => ({
  id: r.id, symbol: r.symbol, side: r.side, size_usd: r.size_usd === null ? null : Number(r.size_usd), leverage: r.leverage,
  stop_loss_pct: r.stop_loss_pct === null ? null : Number(r.stop_loss_pct), take_profit_pct: r.take_profit_pct === null ? null : Number(r.take_profit_pct),
  source: r.source, reason: r.reason, follow_id: r.follow_id || null, status: r.status, result: r.result, filled_usd: r.filled_usd === null ? null : Number(r.filled_usd), error: r.error,
  created_at: r.created_at, finished_at: r.finished_at,
});

async function activeGrant(accountId) {
  const { rows } = await db.query(`SELECT * FROM aster_auto_grants WHERE account_id = $1 AND status = 'active' AND valid_until > now() LIMIT 1`, [accountId]);
  return rows[0] || null;
}

/* ── grant and revoke ── */

/**
 * The user's wallet approved its account's own RektBull key (`signed`: their ApproveAgent, as the relay takes it) and
 * signed terms for it (`terms`): checked by the relay's rules for RektBull's keys (perps only, the IP lock, 30 days),
 * handed to the signing service, passed on to Aster, and the key claimed for the grant. `before` runs after
 * the checks and before anything is sent (the route's region check).
 */
async function grant(account, body, { before, place = null } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await stops.isStopped('auto_trading')) no('Automatic trading is paused by RektBull for now.', 503, 'stopped');
  let p;
  try { p = relay.parse(body?.signed); } catch (err) { if (err instanceof relay.RelayRefused) no(err.message, err.status, err.code); throw err; }
  const agent = String(p.agentAddress || '').toLowerCase();
  // The key must be this account's own open one before anything goes to Aster; it's claimed with the grant below.
  if (!await keys.claimable(account, agent)) no('This approval names an Aster key that isn\'t this account\'s open RektBull key. Reload the page for a fresh one.', 422, 'wrong_agent');
  const c = relay.check('approveAgent', body.signed, { wallet: account.wallet, autoGrant: true, agent });
  // The terms the user's wallet signed for this key: what the signing service enforces.
  const { v, limits } = checkTerms(account, body?.terms, { agent, until: Number(p.expired) });
  const id = crypto.randomUUID();
  await hlRestoreGate(db); // nothing goes to Aster while the owner's `reshred` runs (checked again below)
  if (before) await before();
  // The signing service takes the terms first: a grant is never on without them there (it signs nothing for a key it
  // has no terms for, not even a close), and a refusal here leaves the grant that's on as it is, nothing sent to Aster.
  try {
    await signerClient.asterSendTerms(body.terms);
  } catch (err) {
    logger.error('aster automatic-trading terms not taken by the signing service; nothing approved', { account: account.id, error: err.message });
    no(`RektBull's signing service didn't take your terms (${err.message}), so nothing was sent to Aster. Try again.`, err instanceof signerClient.SignerRefused ? err.status : 503, 'terms_not_delivered');
  }
  await aster.send({ method: c.method, path: c.path, signed: body.signed, kind: 'user' });
  const g = await db.tx(async t => {
    // The wallet that signed must still be the account's: an unlink meanwhile ended its automatic trading (#214 review).
    if (!await walletChange.stillLinked(t, account.id, account.wallet)) no(`${walletChange.CHANGED} To remove it on Aster too, sign its removal on the Aster page with that wallet.`, 409, 'wallet_changed');
    const k = await keys.claim(t, account, agent);
    await t.query(`UPDATE aster_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active'`, [account.id]);
    const { rows } = await t.query(
      `INSERT INTO aster_auto_grants (id, account_id, wallet, agent_address, ip_whitelist, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, opt_ins, country, seen_at,
         agent_key_id, terms, terms_chain_id, terms_signature, terms_delivered_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8, $9, $10, $11, $12, now(), $13, $14, $15, $16, now()) RETURNING *`,
      [id, account.id, account.wallet.toLowerCase(), agent, p.ipWhitelist, Number(p.expired), limits.max_trade_usd, limits.max_day_usd, limits.max_leverage, limits.markets, limits.opt_ins, place,
        k.id, JSON.stringify(v.terms), v.chainId, v.signature],
    );
    await keys.granted(t, k, id);
    return rows[0];
  });
  return presentGrant(g);
}
const hlRestoreGate = c => require('../hyperliquid/agentKeys').restoreGate(c);

/**
 * Sends the signed terms to the signing service; the grant records that it has them, only while they're still the
 * grant's own (newer terms sent meanwhile aren't marked delivered by this one's answer).
 */
async function deliverTerms(g, body) {
  try {
    await signerClient.asterSendTerms(body);
    const { rows: [r] } = await db.query('UPDATE aster_auto_grants SET terms_delivered_at = now() WHERE id = $1 AND terms_signature = $2 RETURNING *', [g.id, body.signature]);
    if (!r) return { ...g, terms_error: 'Newer terms were sent for this grant meanwhile; the Aster page shows which are in force.' };
    return r;
  } catch (err) {
    logger.error('aster automatic-trading terms not delivered to the signing service', { grant: g.id, error: err.message });
    return { ...g, terms_error: `RektBull's signing service didn't take your terms (${err.message}). Sign them again on the Aster page; until then nothing new is opened.` };
  }
}

/**
 * New terms for the grant that's on, signed by the user's wallet: changed limits, or thin markets turned on or off,
 * without approving the key again (so copy trading and its queued exits carry on). The signing service keeps only the
 * latest the user signed.
 */
async function setTerms(account, body = {}) {
  const g = await activeGrant(account.id);
  if (!g) no('Automatic trading isn\'t on.', 409, 'no_grant');
  if (g.wallet !== String(account.wallet || '').toLowerCase()) no(`This grant was approved by ${g.wallet}: sign in with that wallet to change its terms, or approve a key again.`, 403, 'other_wallet');
  const { v, limits } = checkTerms(account, body, { agent: g.agent_address, until: new Date(g.valid_until).getTime() });
  const { rows: [r] } = await db.query(
    `UPDATE aster_auto_grants SET max_trade_usd = $2, max_day_usd = $3, max_leverage = $4, markets = $5, opt_ins = $6, terms = $7, terms_chain_id = $8,
       terms_signature = $9, terms_delivered_at = NULL
     WHERE id = $1 AND status = 'active' AND (terms->>'issuedAt')::bigint < $10 RETURNING *`,
    [g.id, limits.max_trade_usd, limits.max_day_usd, limits.max_leverage, limits.markets, limits.opt_ins, JSON.stringify(v.terms), v.chainId, v.signature, v.terms.issuedAt]);
  if (!r) no('The grant ended meanwhile, or newer terms are already in place for it.', 409, 'no_grant');
  const out = await deliverTerms(r, body);
  return { grant: presentGrant(out), ...(out.terms_error ? { terms_error: out.terms_error } : {}) };
}

/**
 * Ends the grant: RektBull stops using its key at once (the trade service has it shredded on its next pass) and
 * cancels what's queued. With `signed` (the user's DelAgent for one of this account's RektBull keys), Aster removes the
 * key too. Never blocked.
 */
async function revoke(account, body = {}) {
  const { rows } = await db.query(`UPDATE aster_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status = 'active' RETURNING *`, [account.id]);
  await db.query(`UPDATE aster_auto_intents SET status = 'cancelled', error = 'The automatic-trading grant was revoked.', finished_at = now() WHERE account_id = $1 AND status = 'queued'`, [account.id]);
  let onAster = 'RektBull stopped using its key, and destroys it shortly. To remove it on Aster too, sign the removal on the Aster page.';
  if (body.signed) {
    const p = relay.parse(body.signed);
    const { rows: mine } = await db.query('SELECT 1 FROM aster_agent_keys WHERE account_id = $1 AND address = $2', [account.id, String(p.agentAddress || '').toLowerCase()]);
    if (!mine.length) no('That removal names a key that isn\'t one of this account\'s RektBull keys.', 400, 'bad_request');
    await relay.relay('delAgent', body.signed, { wallet: account.wallet });
    onAster = 'RektBull\'s key is removed from your Aster account.';
  }
  return { revoked: rows.length > 0, grant: presentGrant(rows[0]) || null, on_aster: onAster };
}

/* ── queueing an order ── */

/** What automatic opens used of the last 24 hours: what filled, or the full amount while that isn't known yet. */
async function usedToday(accountId, { client = db, except = null, statuses = COUNTED } = {}) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(COALESCE(filled_usd, size_usd)), 0) AS used FROM aster_auto_intents
     WHERE account_id = $1 AND side <> 'close' AND status IN ${fixed(statuses, [COUNTED, SENT])} AND created_at > now() - interval '24 hours'
       AND ($2::uuid IS NULL OR id <> $2)`,
    [accountId, except],
  );
  return Number(rows[0].used);
}

/**
 * Why automatic trading won't open in market `m` for a grant with these opt-ins, or null. Not listed: for no one. Thin
 * (24-hour volume under ASTER_AUTO_MIN_DAY_VOLUME_USD): only for a user who opted into thin markets.
 */
function marketRefusal(m, opted = []) {
  if (!m) return 'it isn\'t listed';
  if (!(m.volume_usd >= env.asterAutoMinDayVolumeUsd) && !opted.includes('thin')) {
    return `its 24-hour volume ($${Math.round(m.volume_usd || 0).toLocaleString('en-US')}) is under $${env.asterAutoMinDayVolumeUsd.toLocaleString('en-US')}, and you haven't opted into thin markets`;
  }
  return null;
}
async function market(symbol, { fresh = false } = {}) { return (await markets.list({ fresh })).markets.find(m => m.symbol === symbol) || null; }

/**
 * Queues an automatic order: { symbol, side: long|short|close, size_usd, leverage, stop_loss_pct?, take_profit_pct? }.
 * Checked now against the grant; checked again against the market just before it's signed.
 */
async function queue(account, input, { source = 'user', reason = null, followId = null, closeOf = null, inTx = null } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await stops.isStopped('auto_trading')) no('Automatic trading is paused by RektBull for now. You can still trade on the Aster page yourself.', 503, 'stopped');
  const g = await activeGrant(account.id);
  if (!g) no('There is no active automatic-trading grant for this account on Aster. Approve RektBull\'s key on the Aster page first.', 409, 'no_grant');
  const symbol = String(input?.symbol || '');
  if (!SYMBOL.test(symbol)) no('symbol must be an Aster market, such as BTCUSDT.', 400, 'bad_request');
  const side = input?.side;
  if (!['long', 'short', 'close'].includes(side)) no('side must be long, short or close.', 400, 'bad_request');
  let size = null; let lev = null; let sl = null; let tp = null;
  if (side !== 'close') {
    // The grant's markets hold opens only: a position opened before new terms narrowed them can always be closed (AS2-3;
    // the signing service needs no terms for a close either).
    if (g.markets && !g.markets.includes(symbol)) no(`Your grant only covers ${g.markets.join(', ')}.`, 422, 'market_not_allowed');
    // Openings only for the wallet that approved the key, and only for a follow that's still on (closes never wait).
    if (account.wallet && g.wallet !== String(account.wallet).toLowerCase()) no(`Automatic trading on Aster was approved by ${g.wallet}, not this account's wallet now: approve RektBull's key again with it. Nothing was queued.`, 409, 'other_wallet');
    if (followId && !(await followActive(followId))) no('This copy was stopped. Nothing was queued.', 409, 'follow_stopped');
    const refusal = marketRefusal(await market(symbol), g.opt_ins || []);
    if (refusal) no(`Automatic trading doesn't open positions in ${symbol}: ${refusal}.`, 422, 'market_not_deep');
    size = Number(input.size_usd);
    if (!(size >= MIN_ORDER_USD)) no(`size_usd must be at least $${MIN_ORDER_USD}.`, 400, 'bad_request');
    if (size > Number(g.max_trade_usd)) no(`$${size} is over your per-trade amount of $${Number(g.max_trade_usd)}.`, 422, 'over_trade_limit');
    lev = Number(input.leverage ?? 1);
    const cap = Math.min(g.max_leverage, env.asterAutoMaxLeverage);
    if (!(Number.isInteger(lev) && lev >= 1 && lev <= cap)) no(`leverage must be a whole number from 1 to ${cap}.`, 422, 'over_leverage');
    if (input.stop_loss_pct !== undefined && input.stop_loss_pct !== null) {
      sl = Number(input.stop_loss_pct);
      if (!(sl >= 0.5 && sl < 100 / lev)) no(`stop_loss_pct must be at least 0.5 and under ${Math.floor(10000 / lev) / 100} at ${lev}x.`, 400, 'bad_request');
    }
    if (input.take_profit_pct !== undefined && input.take_profit_pct !== null) {
      tp = Number(input.take_profit_pct);
      if (!(tp >= 0.5 && tp <= 500)) no('take_profit_pct must be 0.5 to 500.', 400, 'bad_request');
    }
  }
  // The 24-hour check and the insert under one lock per account, so two queues side by side can't both pass (audit B, 3).
  const row = await db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1, $2)', [ACCOUNT_LOCK_ID, Number(account.id)]);
    // inTx (copy trading): the read's lease fenced before the insert, and its copy's record after, in this transaction.
    if (inTx?.before) await inTx.before(c);
    if (side !== 'close') {
      const used = await usedToday(account.id, { client: c });
      if (used + size > Number(g.max_day_usd)) no(`That would open $${used + size} in 24 hours, over your $${Number(g.max_day_usd)} a day.`, 422, 'over_day_limit');
    }
    const { rows } = await c.query(
      `INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, stop_loss_pct, take_profit_pct, source, reason, follow_id, close_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [crypto.randomUUID(), account.id, g.id, symbol, side, size, lev, sl, tp, source === 'agent' ? 'agent' : 'user', reason ? String(reason).slice(0, 500) : null, followId, side === 'close' ? closeOf : null],
    );
    if (inTx?.after) await inTx.after(c, rows[0]);
    return rows[0];
  });
  return presentIntent(row);
}

/* ── the fee on each order ── */

const decided = intent => intent.source === 'agent';
/**
 * { builder, feeRate } for an automatic order, or null for none:
 *   - an order the user queued: their own rate (0.025%), on a close only where it's approved;
 *   - one RektBull decided: 0.05% to open; to close, 0.10% at a profit, nothing at a loss, never above what's approved.
 */
function feeFor(intent, { close, profit = false, approved = Infinity }) {
  const b = relay.builder();
  if (!b) return null;
  const r = relay.decidedRates();
  const at = rate => ({ builder: b.address, feeRate: rate });
  if (!decided(intent)) return !close || approved >= Number(b.rate) ? at(b.rate) : null;
  if (!close) return at(r.open);
  if (!profit) return null;
  return approved >= Number(r.profitClose) ? at(r.profitClose) : approved >= Number(r.open) ? at(r.open) : approved >= Number(b.rate) ? at(b.rate) : null;
}

/* ── sending ── */

async function fail(intent, message) {
  await db.query(`UPDATE aster_auto_intents SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [intent.id, message]);
  logger.info('automatic Aster order refused', { intent: intent.id, reason: message });
}

const band = () => env.asterAutoPriceBandBps / 10000;
/** The IOC order's limit: the band's edge, rounded to the tick toward the mark (a buy down, a sale up), so rounding
 * never widens the band. */
function limitPx(mark, buy, tick) {
  const edge = mark * (1 + (buy ? 1 : -1) * band());
  const down = A.toStep(edge, tick);
  return buy || Number(down) >= edge - 1e-12 ? down : A.toStep(Number(down) + Number(tick) * 1.5, tick);
}
/** An open's quantity for size USD at limit px: a buy at its limit, a short at its limit over 1 - band and the band above. */
const openQty = (size, px, buy, step) => A.toStep(Number(size) / (buy ? Number(px) : Number(px) * (1 + band()) / (1 - band())), step);
const filledOf = o => Number(o?.executedQty || 0) * Number(o?.avgPrice || 0);

/** The order was sent, but what it did isn't known: it counts at its full amount until reconcile() reads it from Aster. */
// A copy's close whose outcome isn't known: if it closed the copy, the copy's exits may still rest, and they're cancelled
// only once the close is read back, which needs a key of that Aster account; the user is told which orders to look for
// (#264 review 8).
const closeExitsNote = symbol => ` If it closed the copy, the copy's stop-loss or take-profit may still be resting on Aster: RektBull cancels it once it can read the close back, but if automatic trading has ended for this account, cancel it on the Aster page, or it could close part of your own ${symbol} position.`;
const directExitsNote = symbol => ` If it closed the whole position, a stop-loss or take-profit RektBull placed on it may still be resting on Aster: RektBull cancels it once it can read the close back, but if automatic trading has ended for this account, cancel it on the Aster page, or it could close part of a ${symbol} position you open later.`;
/** A direct close's record of what it covers (its side, and opens filled before its read of the position): coversOf. */
const coversOf = results => (Array.isArray(results) ? results : []).find(x => x?.exit && x.covers)?.covers || null;
async function unknown(intent, message, results = []) {
  const note = intent.close_of ? closeExitsNote(intent.symbol) : coversOf(results) ? directExitsNote(intent.symbol) : '';
  await db.query(`UPDATE aster_auto_intents SET status = 'unknown', result = $3, error = $2, finished_at = now() WHERE id = $1`,
    [intent.id, `${message} It may have filled: RektBull is checking with Aster, and counts it at its full amount until then. Check your positions on the Aster page.${note}`, JSON.stringify(results)]);
  logger.warn('automatic Aster order outcome unknown', { intent: intent.id, reason: message });
}

/**
 * The main order's final state. Aster answers an order with RESULT (asked for); an answer that still isn't final is read
 * back once by the order's client id (the intent's id). null when it still isn't known.
 */
async function settled(o, intent, g, purpose) {
  if (SETTLED.has(o?.status)) return o;
  const again = await call(g, 'queryOrder', { symbol: intent.symbol, origClientOrderId: intent.id }, purpose).catch(() => null);
  return SETTLED.has(again?.status) ? again : null;
}

/**
 * What a copy's close may close: at most what the copy itself filled, on its side, and nothing once its own stop-loss
 * or take-profit has filled (audit B, finding 2). { qty } or { none: reason }.
 */
async function copiedQty(intent, pos, g, purpose) {
  let { rows: [open] } = await db.query('SELECT * FROM aster_auto_intents WHERE id = $1 AND account_id = $2', [intent.close_of, intent.account_id]);
  if (!open || open.side === 'close') return { none: 'the copy it closes isn\'t known' };
  // Only in the Aster account the copy was opened in: never sized from, or read back through, another wallet's.
  const { rows: [og] } = await db.query('SELECT wallet FROM aster_auto_grants WHERE id = $1', [open.grant_id]);
  if (og?.wallet !== g.wallet) return { none: `the copy was opened in ${og?.wallet || 'another wallet'}'s Aster account, not ${g.wallet}'s: close it there on the Aster page` };
  const amt = Number(pos.positionAmt);
  const side = amt > 0 ? 'long' : 'short';
  // What still rests of the copy's exits is cancelled (failSweeping): one a later pass placed could close part of a
  // position on the copy's side the user opens later (#264 review).
  if (side !== open.side) return { none: `your ${intent.symbol} position is a ${side}, and the copy was a ${open.side}: copying didn't open it`, sweep: true };
  if (open.status === 'unknown') { // read it from Aster first: the close is sized from what it filled, never what it asked for
    open = await settle(open);
    if (open.status === 'unknown') return { wait: `what the copy filled can't be read from Aster yet (${open.why || 'it isn\'t settled'})` };
  }
  if (open.status !== 'done') return { none: 'the copy never opened' };
  const filledOf = rs => Number((Array.isArray(rs) ? rs : []).find(x => !x.exit)?.executedQty || 0);
  const copied = filledOf(open.result);
  if (!(copied > 0)) return { none: 'the copy never filled' };
  // What earlier closes of this copy already took (one that only partly filled is followed by another).
  const { rows: before } = await db.query(`SELECT status, result FROM aster_auto_intents WHERE close_of = $1 AND side = 'close' AND id <> $2 AND status IN ('sending', 'unknown', 'done')`, [open.id, intent.id]);
  if (before.some(b => b.status !== 'done')) return { wait: 'an earlier close of this copy is still being read back' };
  const qty = copied - before.reduce((a, b) => a + filledOf(b.result), 0);
  if (!(qty > copied * 1e-9)) return { none: 'the copy is already closed' };
  const results = Array.isArray(open.result) ? open.result : [];
  const exits = [];
  let byExits = 0; // what the copy's own stop-loss or take-profit already closed of it (one may have partly filled)
  let filledExit = false;
  const exitIds = []; // Aster's ids for them, as read back (one named only by its client order id included)
  for (const { ref, st, fresh } of await readExits(g, intent.symbol, results, purpose)) { // its stop-loss and take-profit, once each
    if (st?.orderId !== undefined) exitIds.push(String(st.orderId));
    if (st?.status === 'FILLED') filledExit = true;
    byExits += Number(st?.executedQty) || 0;
    if (['NEW', 'PARTIALLY_FILLED'].includes(st?.status) || fresh) exits.push(ref); // one still being sent: cancelled too
  }
  // Closed already by its own exits: nothing is sent, and what still rests of them (the other one, or the rest of one
  // that partly filled) is cancelled, so it can't close the user's own position later.
  const fresh = freshNames(results); // a retry's exit that may still arrive: a -2011 for it isn't taken as gone
  if (filledExit || !(qty - byExits > copied * 1e-9)) return { none: 'the copy was already closed by its own stop-loss or take-profit', exits, fresh };
  // Something else reduced the position since the copy opened (the user, or a liquidation): that counts as closing the
  // copy first (OPEN_ITEMS 9), so what's left to close is only what copying opened and nothing else closed. What the
  // user opened since is never closed, and a copy closed in full by hand closes nothing.
  const ours = new Set([...exitIds, ...[open, ...before].flatMap(r => (Array.isArray(r.result) ? r.result : []).filter(x => x.orderId).map(x => String(x.orderId)))]);
  const reducing = open.side === 'long' ? 'SELL' : 'BUY';
  // Counted from the copy's own first fill, not from when it was queued: what the user traded before it filled was their
  // own position's, not the copy's (#215 review). Its fills are among the trades read; if they aren't, from the queue.
  const trades = await tradesSince(g, intent.symbol, new Date(open.created_at).getTime(), purpose);
  const entry = String(results.find(x => !x.exit && x.orderId)?.orderId || '');
  const filledAt = Math.min(...trades.filter(t => entry && String(t.orderId) === entry).map(t => Number(t.time)).filter(n => n > 0));
  const since = Number.isFinite(filledAt) ? filledAt : new Date(open.created_at).getTime();
  const byHand = trades.filter(t => t.side === reducing && Number(t.time) >= since && !ours.has(String(t.orderId))).reduce((a, t) => a + (Number(t.qty) || 0), 0);
  const left = qty - byExits - byHand;
  if (!(left > copied * 1e-9)) return { none: `your ${intent.symbol} position was reduced outside copying since the copy opened, by at least what copying opened, so what's held now is your own: close it on the Aster page if you want to`, exits, fresh };
  return { qty: Math.min(Math.abs(amt), left), exits, fresh };
}

/**
 * The account's trades in symbol since `since` (ms), read with RektBull's key (Aster's userTrades: at most 7 days and
 * 1000 trades a read), all of them: a read that can't be completed throws, so nothing is sized from part of them.
 */
async function tradesSince(g, symbol, since, purpose, { stopAt = Infinity } = {}) {
  const WEEK = 7 * 86400000;
  const all = [];
  const end = Date.now();
  const seen = new Set();
  let from = since;
  for (let reads = 0; reads < 12; reads++) {
    if (from > end) return all;
    const to = Math.max(from + 1, Math.min(from + WEEK, end)); // Aster wants the end after the start
    beat(stopAt); // checked before each read (#268 review 3)
    const got = await call(g, 'userTrades', { symbol, startTime: String(from), endTime: String(to), limit: '1000' }, purpose);
    if (!Array.isArray(got)) throw new Error('your trades couldn\'t be read');
    for (const t of got) { const k = String(t.id ?? `${t.orderId}:${t.time}:${t.qty}`); if (!seen.has(k)) { seen.add(k); all.push(t); } }
    if (got.length < 1000) { from = to + 1; continue; }
    // A full read: the next starts at its last millisecond, so trades that share it aren't skipped; those already read
    // are counted once (#215 review).
    const last = Math.max(...got.map(t => Number(t.time)));
    if (!(last > from)) throw new Error('your trades couldn\'t be read in full (a full read all in one millisecond)');
    from = last;
  }
  throw new Error('you have more trades since the copy opened than RektBull reads at once');
}

/**
 * A copy's close that can't be sized yet: back in the queue, to be tried again on a later pass. tried_at puts it behind
 * orders not yet tried, so closes that wait never hold up the rest of the queue.
 */
async function later(intent, why) {
  await db.query(`UPDATE aster_auto_intents SET status = 'queued', error = $2, tried_at = now() WHERE id = $1 AND status = 'sending'`, [intent.id, why]);
}

/**
 * A copy's close that took only part of the copy: another is queued for the rest (sized again from what's left), up to
 * COPY_CLOSE_TRIES in all. Returns what the user is told.
 */
async function closeRest(intent, what, q = db) { // q: the transaction that records the close, so both or neither land
  const { rows: [{ n }] } = await q.query(`SELECT count(*)::int AS n FROM aster_auto_intents WHERE close_of = $1 AND side = 'close'`, [intent.close_of]);
  if (n >= COPY_CLOSE_TRIES) return `${what}, after ${n} tries. Close the rest on the Aster page; the copy's stop-loss stays on it until then.`;
  await q.query(
    `INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source, reason, follow_id, close_of)
     SELECT $2, account_id, grant_id, symbol, 'close', size_usd, leverage, source, reason, follow_id, close_of FROM aster_auto_intents WHERE id = $1`,
    [intent.id, crypto.randomUUID()]);
  return `${what}: the rest is being closed next.`;
}

/**
 * Once a copy is closed, its own stop-loss and take-profit are cancelled: placed at the copy's size, left resting they
 * could later close a position the user holds themselves in the same symbol. After the close, not before, so a close
 * that doesn't go through leaves the copy still protected. A warning for the user when one couldn't be cancelled.
 */
async function cancelExits(refs, intent, g, purpose, results, { fresh = new Set(), before, stopAt = Infinity } = {}) {
  const left = [];
  const deferred = []; // out of time for this go: not sent, left to the next pass (not a failure the user is told of)
  for (const ref of refs) {
    if (Date.now() > stopAt) { deferred.push(exitName(ref)); continue; }
    try {
      // The grant still held (#264 review), checked just before the hand-off (#264 review 7): the signing service holds
      // only opens to send later.
      const r = await call(g, 'cancel', { symbol: intent.symbol, ...ref }, purpose, { last: before });
      if (r?.status !== 'CANCELED') left.push(exitName(ref));
    } catch (err) {
      if (err instanceof db.HoldLost) throw err;
      // Aster's "Unknown order sent", or the signing service's no_order (it signed none by that id, or Aster shows none):
      // it's gone already, unless it's a retry's that may still be on its way (inFlight).
      const gone = err.asterCode === -2011 || err.code === 'no_order';
      if (!gone || fresh.has(exitName(ref))) left.push(exitName(ref));
    }
  }
  results.push({ exit: true, cancelled: refs.map(exitName).filter(o => !left.includes(o) && !deferred.includes(o)), ...(left.length ? { not_cancelled: left } : {}), ...(deferred.length ? { deferred } : {}) });
  if (!left.length) return null;
  logger.error('Aster copy closed, but its stop-loss or take-profit couldn\'t be cancelled', { intent: intent.id, left });
  return cancelLeftWarning(intent); // cancelled again by the next passes (restoreExits, AS2-2)
}

/**
 * An exit's trigger price for an open filled at `avg`: its stop-loss or take-profit percent from there, and a stop-loss the
 * position's liquidation (at `liq`, as Aster shows it) would always come before brought in to just inside it (AS2-4).
 * { stopPrice, up (it triggers on a rise), note (when brought in) }.
 */
function exitTrigger(intent, type, avg, m, liq) {
  const buy = intent.side === 'long';
  const stop = type === 'STOP_MARKET';
  const up = stop ? !buy : buy;
  const pct = Number(stop ? intent.stop_loss_pct : intent.take_profit_pct);
  const asked = A.toStep(avg * (1 + (up ? 1 : -1) * pct / 100), m.tick);
  const inside = stop ? liqStop.stopInside(asked, { entry: avg, liq, long: buy }) : null;
  if (inside === null) return { stopPrice: asked, up, note: null };
  // Rounded towards the entry (toStep rounds down: a long's goes up a tick), and placed only strictly inside the
  // liquidation: with no tick between them, as asked, and the user told so (#264 review).
  // Towards the entry first; if that lands on it, the other way, if that's still inside the liquidation.
  const down = A.toStep(inside, m.tick);
  const upTick = Number(down) < inside ? A.toStep(Number(down) + Number(m.tick) * 1.5, m.tick) : down;
  const stopPrice = (buy ? [upTick, down] : [down, upTick]).find(px => liqStop.inside(px, { entry: avg, liq, long: buy }));
  if (!stopPrice) return { stopPrice: asked, up, note: liqStop.noRoom(asked, liq, buy) };
  // Brought in past the mark it would trigger at once (Aster refuses it), where the one asked for still waits: placed as
  // asked, so the position keeps a stop, and the user told (#264 review 8).
  if (m.mark > 0 && liqStop.firesAt(stopPrice, m.mark, buy) && !liqStop.firesAt(asked, m.mark, buy)) {
    return { stopPrice: asked, up, note: liqStop.markPast(asked, stopPrice, m.mark, liq, buy) };
  }
  return { stopPrice, up, note: liqStop.broughtIn(asked, stopPrice, liq, buy) };
}

/**
 * Places an open's stop-loss and take-profit (those of `types`): reduce-only market triggers at Aster's mark price, so
 * they can only close what was opened, for `qty` from its fill price `avg`, each under its own client order id (exitCid),
 * recorded in `results` even when it fails, so one Aster took whose answer was lost is found by it. Returns notes for the
 * user (a stop-loss brought in); throws when one couldn't be placed, what was placed before it staying in `results`.
 */
const LIQ_READ_MS = 3000;
/** The position's liquidation price as Aster shows it, or null: unread (failed, or slower than LIQ_READ_MS), or none. */
async function liqOf(g, symbol, purpose) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), LIQ_READ_MS); });
  try {
    return await Promise.race([positionOf(g, symbol, purpose).then(p => Number(p?.liquidationPrice) || null, () => null), late]);
  } finally { clearTimeout(timer); }
}

async function placeExits(g, intent, m, { types, qty, avg, liq, results, purpose, triggers = {}, cids = {}, before, notes = [] }) {
  // notes: the caller's, so a stop-loss's note survives a take-profit that fails after it (#264 review).
  const buy = intent.side === 'long';
  for (const type of types) {
    const { stopPrice, note } = triggers[type] || exitTrigger(intent, type, avg, m, liq);
    // A stop closes at a loss: no fee. On a trade RektBull decided, the take-profit closes at a profit and carries that fee.
    const exitFee = type === 'TAKE_PROFIT_MARKET' && decided(intent) ? { builder: relay.builder()?.address, feeRate: relay.decidedRates().profitClose } : null;
    const clientOrderId = cids[type] || exitCid(intent.id, type);
    try {
      // The grant still held (#264 review), checked just before the hand-off, after the key and terms reads (#264 review
      // 7): nothing sent once a revoke may have gone through.
      results.push({ exit: type, clientOrderId, ...(await call(g, 'order', { symbol: intent.symbol, side: buy ? 'SELL' : 'BUY', type, quantity: qty, stopPrice, reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: clientOrderId, ...(exitFee || {}) }, purpose, { last: before })) });
    } catch (err) {
      results.push({ exit: type, clientOrderId, error: err.message });
      throw err;
    }
    if (note) { notes.push(note); results[results.length - 1].liq_note = note; } // kept with it (#264 review)
  }
  return notes;
}

/**
 * Opens that filled without all their stop-loss and take-profit, and copies' closes whose stop-loss or take-profit
 * couldn't be cancelled (exits_missing_since): what's missing is placed (AS2-1), or what's left cancelled (AS2-2), for up
 * to EXITS_GIVE_UP_MS; then, or once it can't be, the user is told. RektBull's pause doesn't hold up placing them (it
 * only adds protection: reduce-only orders); cancels wait for it to end, as a read-back's do.
 */
async function restoreExits() {
  // A direct close's sweep not run yet is due at once: it's left to this pass, after the queued closes (#268 review).
  const { rows } = await db.query(
    `SELECT * FROM aster_auto_intents WHERE status IN ('done', 'failed') AND exits_missing_since IS NOT NULL
       AND (exits_missing_since < now() - make_interval(secs => $1)
         OR (side = 'close' AND close_of IS NULL AND jsonb_typeof(result) = 'array' AND result @> '[{"sweep": true}]' AND NOT result @> '[{"swept": true}]'))
       ORDER BY random() LIMIT 10`, [EXITS_RETRY_AFTER_MS / 1000]);
  // In random order: ten that can't be done yet never hold up the rest. Within RECOVERY_MS in all (#268 review).
  const stopAt = Date.now() + RECOVERY_MS;
  for (const r of rows) {
    if (Date.now() > stopAt) break; // the rest next pass
    try {
      // Protective, as closes are: what it reads and sends only protects a position (#264 review).
      await usage.protective(() => (r.side === 'close' ? retryCancels(r, { stopAt }) : restoreExitsOf(r, { stopAt })));
    } catch (err) {
      if (err instanceof OutOfTime) break; // the rest next pass (#268 review 3)
      logger.warn('automatic Aster exits not restored yet', { intent: r.id, error: err.message });
    }
  }
}

/** Records a recovery pass: what it did, a new note for the user (null keeps the last), and whether it's finished. */
async function recordExits(r, results, message, done, swap = null) {
  // With `swap` (a warning given before): the message takes that warning's place, or is added when it isn't there, and
  // the rest of what the user was told is kept (#268 review 7). Without it, the message is what the user is told.
  await db.query(
    `UPDATE aster_auto_intents SET result = COALESCE(result, '[]'::jsonb) || $2::jsonb,
       error = CASE WHEN $3::text IS NULL THEN error WHEN $5::text IS NULL THEN $3::text
                    WHEN strpos(COALESCE(error, ''), $5::text) > 0 THEN replace(error, $5::text, $3::text)
                    ELSE concat_ws(' ', error, $3::text) END,
       exits_missing_since = CASE WHEN $4 THEN NULL ELSE exits_missing_since END WHERE id = $1 AND exits_missing_since IS NOT NULL`,
    [r.id, JSON.stringify(results), message, done, swap]);
}

const PLACED = ['NEW', 'PARTIALLY_FILLED', 'FILLED'];

/**
 * Runs fn() while the grant, read again now, is still on, with its row held (FOR SHARE) until fn returns: a revoke that
 * lands meanwhile waits for it, and nothing is signed once it has (#264 review). { ended } or { out }.
 */
const whileGrantOn = (grantId, fn) => db.holdTx(async (c, alive) => {
  const { rows: [g] } = await c.query('SELECT status, valid_until FROM aster_auto_grants WHERE id = $1 FOR SHARE', [grantId]);
  if (!g || g.status !== 'active' || new Date(g.valid_until).getTime() < Date.now() + 30000) return { ended: true };
  await alive();
  return { out: await fn(alive) }; // fn calls alive again just before each request it sends
});

async function restoreExitsOf(r, { stopAt = Infinity } = {}) {
  const past = Array.isArray(r.result) ? r.result : [];
  const results = [];
  const finish = message => recordExits(r, results, message, true);
  const due = missingExits(r, past);
  if (!due.length) return finish(null);
  // Within the pass's recovery time (#268 review 3): checked before each stage of reads or sends, and past it nothing
  // more is started; what's done is kept, and the rest waits for the next pass (its 30 minutes still count).
  const late = () => Date.now() > stopAt;
  if (late()) return null;
  const purpose = `exits:${r.id}`.slice(0, 80);
  const left = (types, why) => `The position opened, but its ${exitNames(types)} couldn't be placed: ${String(why).replace(/\.+$/, '')}. Set ${types.length > 1 ? 'them' : 'it'} on the Aster page.`;
  // Stopping here hands the exits back to the user: first, one sent before whose answer was lost is looked for by its
  // client order id (a read), so the user isn't told to set one Aster holds (or is told when it can't say).
  // Every client order id an exit was sent under (each attempt's, recorded even when it failed).
  const tried = type => [...new Set([exitCid(r.id, type), ...past.filter(x => x.exit === type && x.clientOrderId).map(x => String(x.clientOrderId))])];
  // What Aster shows of an exit, over every id it was tried under: the one placed, else one it holds that isn't (cancelled,
  // expired, rejected), else NONE. A read that fails throws.
  const readExit = async (g, type) => {
    let other = null;
    for (const clientOrderId of tried(type)) {
      beat(stopAt);
      const st = await exitState(g, r.symbol, { origClientOrderId: clientOrderId }, purpose);
      if (PLACED.includes(st.status)) return { ...st, clientOrderId };
      if (st.status !== 'NONE' && !other) other = { ...st, clientOrderId };
    }
    return other || { status: 'NONE' };
  };
  const reader = await readerFor(r.grant_id);
  const handBack = async (say, kept = []) => { // kept: notes of exits placed this pass, said first (#264 review 6)
    // Out of time, now or during its reads: the user is told next pass, keeping what was placed this pass (#268 review 3).
    const later = () => recordExits(r, results, kept.length ? kept.join(' ') : null, false);
    if (late()) return later();
    const live = []; const unread = [];
    // Those placed this pass are known placed: the caller's notes say so (kept), never "though the answer was lost".
    const placedHere = due.filter(t => results.some(y => y.exit === t && y.orderId && !y.read_back));
    for (const type of due.filter(t => !placedHere.includes(t))) {
      let st = null;
      try { st = reader ? await readExit(reader, type) : null; } catch (err) { if (err instanceof OutOfTime) return later(); }
      if (st?.status === 'NONE') continue;
      if (!st?.status) { unread.push(type); continue; }
      if (PLACED.includes(st.status)) {
        live.push(type);
        results.push({ exit: type, clientOrderId: st.clientOrderId, orderId: st.orderId, status: st.status, read_back: true });
      }
    }
    const rest = due.filter(x => !live.includes(x) && !unread.includes(x) && !placedHere.includes(x));
    const notes = [...kept];
    const said = rest.length ? say(rest) : null;
    if (said) notes.push(said);
    if (live.length) notes.push(`Aster shows its ${exitNames(live)} placed though the answer was lost: check on the Aster page that ${live.length > 1 ? 'they still match' : 'it still matches'} the position.`);
    if (unread.length) notes.push(`Whether its ${exitNames(unread)} was placed (its answer was lost) couldn't be read from Aster, and RektBull has stopped trying: check the Aster page, and set ${unread.length > 1 ? 'them' : 'it'} there if ${unread.length > 1 ? 'they aren\'t' : 'it isn\'t'}.`);
    return finish(notes.join(' ') || null);
  };
  const fill = past.find(x => !x.exit && Number(x.executedQty) > 0);
  const opened = Number(fill?.executedQty || 0); const avg = Number(fill?.avgPrice || 0);
  if (!(opened > 0) || !(avg > 0)) return handBack(x => left(x, 'its fill price couldn\'t be read'));
  if (Date.now() - new Date(r.exits_missing_since).getTime() > EXITS_GIVE_UP_MS) return handBack(x => left(x, `RektBull tried for ${EXITS_GIVE_UP_MS / 60000} minutes`));
  const { rows: [g] } = await db.query('SELECT * FROM aster_auto_grants WHERE id = $1', [r.grant_id]);
  if (!g || g.status !== 'active' || new Date(g.valid_until).getTime() < Date.now() + 30000) return handBack(x => left(x, 'automatic trading ended for this account first'));
  // A copy's close under way is waited for (it cancels what's placed; placing during it could leave one behind); what
  // its closes took isn't protected again.
  const { rows: closes } = await db.query(`SELECT status, result FROM aster_auto_intents WHERE close_of = $1 AND side = 'close'`, [r.id]);
  if (closes.some(c => ['queued', 'sending', 'unknown'].includes(c.status))) return null;
  const qtyOf = rs => Number((Array.isArray(rs) ? rs : []).find(x => !x.exit)?.executedQty || 0);
  const closed = closes.filter(c => c.status === 'done').reduce((a, c) => a + qtyOf(c.result), 0);
  const none = x => `The copy closed before its ${exitNames(x)} was placed: none is needed now.`;
  if (closed >= opened * (1 - 1e-9)) return handBack(none);
  if (r.follow_id) { // closed without a close of its own: nothing of the copy is left to protect
    const { rows: [c] } = await db.query('SELECT status, aster_close_intent FROM hl_copy_trades WHERE aster_open_intent = $1', [r.id]);
    if (c && c.status !== 'open' && !c.aster_close_intent && !closes.length) return handBack(none);
  }
  const buy = r.side === 'long';
  beat(stopAt);
  const pos = await positionOf(g, r.symbol, purpose); // can't be read: next pass
  const amt = Number(pos?.positionAmt || 0);
  if (!amt || (amt > 0) !== buy) return handBack(x => `The position was closed before its ${exitNames(x)} was placed: none is needed now.`);
  // What its exits already took of it (one may have filled, or partly): never protected again, and nothing is placed
  // once they and the closes used it up, so a new exit never reduces what the user holds of their own (#264 review).
  const exits = await readExits(g, r.symbol, past, purpose, { stopAt }); // can't be read, or out of time: next pass
  const byExits = exits.reduce((a, { st }) => a + (Number(st?.executedQty) || 0), 0);
  if (exits.some(({ st }) => st?.status === 'FILLED') || !(opened - closed - byExits > opened * 1e-9)) {
    return handBack(x => `The position's own stop-loss or take-profit closed it before its ${exitNames(x)} was placed: none is needed now.`);
  }
  // The same position, not one opened since on the same side: nothing in this market was sold back (bought back, for a
  // short) since the open but the copy's own closes and exits. Otherwise its exits, at the old fill price, aren't placed.
  const reducedElsewhere = async now => { // can't be read: throws (next pass)
    const ours = new Set([...past, ...closes.flatMap(c => (Array.isArray(c.result) ? c.result : []))].filter(x => x.orderId).map(x => String(x.orderId)));
    for (const { st } of now) if (st?.orderId !== undefined && st?.orderId !== null) ours.add(String(st.orderId));
    const trades = await tradesSince(g, r.symbol, new Date(r.created_at).getTime(), purpose, { stopAt });
    // From the open's own first fill, as copiedQty counts: what the user traded before it filled was their own (#264 review).
    const entry = String(fill?.orderId || '');
    const filledAt = Math.min(...trades.filter(t => entry && String(t.orderId) === entry).map(t => Number(t.time)).filter(n => n > 0));
    const since = Number.isFinite(filledAt) ? filledAt : new Date(r.created_at).getTime();
    return trades.some(t => t.side === (buy ? 'SELL' : 'BUY') && Number(t.time) >= since && !ours.has(String(t.orderId)));
  };
  const reducedNote = x => left(x, 'the position was reduced or closed since it opened, so they would no longer match it');
  if (await reducedElsewhere(exits)) return handBack(reducedNote);
  // Any Aster took though its answer was lost: read back by client order id, never sent twice. One Aster cancelled,
  // expired or rejected isn't sent again under the same id: the user is told.
  const missing = [];
  const cids = {};
  if (late()) return null;
  for (const type of due) {
    const st = await readExit(g, type); // can't be read: next pass
    // A retry recorded under ATTEMPT_SETTLE_MS ago that Aster doesn't show may still be on its way (a service that
    // stopped after handing it over): waited for, never sent again under a new id beside it (#264 review).
    if (st.status === 'NONE' && past.some(x => x.exit === type && inFlight(x, null))) return null;
    if (st.status === 'NONE') {
      const attempt = tried(type).length; // the next id: none of those tried is Aster's
      if (attempt > EXIT_ATTEMPTS) return handBack(x => left(x, `Aster took none of ${EXIT_ATTEMPTS + 1} tries`));
      cids[type] = exitCid(r.id, type, attempt);
      missing.push(type);
    } else if (PLACED.includes(st.status)) results.push({ exit: type, clientOrderId: st.clientOrderId, orderId: st.orderId, status: st.status, read_back: true });
    else results.push({ exit: type, clientOrderId: st.clientOrderId, orderId: st.orderId, status: st.status, read_back: true, not_placed: true, error: `Aster shows it ${st.status}` });
  }
  beat(stopAt);
  const m = await market(r.symbol, { fresh: true });
  if (!m || !(m.mark > 0)) return null;
  const liq = Number(pos.liquidationPrice) || null;
  // At what's left of the open, never more than the position now (reduce-only either way), from its fill price. One whose
  // trigger the price has already passed would fire at once: not placed, and the user told.
  const qty = A.toStep(Math.min(opened - closed - byExits, Math.abs(amt)), m.step);
  const triggers = Object.fromEntries(missing.map(type => [type, exitTrigger(r, type, avg, m, liq)]));
  const passed = missing.filter(type => (triggers[type].up ? !(Number(triggers[type].stopPrice) > m.mark) : !(Number(triggers[type].stopPrice) < m.mark)));
  const placeNow = missing.filter(type => !passed.includes(type));
  const notes = [];
  const placedNotes = []; // a stop-loss's note, kept though a take-profit after it fails (#264 review)
  // What's left of the copy, though some, is under Aster's lot size: nothing can be placed for it, and the user is told,
  // never left with the note that it's being placed (#264 review 8).
  const dust = (x, how = '') => (x.length ? `What's left of the copy${how} is less than Aster's smallest ${r.symbol} order (${m.step}), so its ${exitNames(x)} couldn't be placed for it: close it on the Aster page if you don't want it held.` : null);
  if (placeNow.length && !(Number(qty) > 0)) notes.push(dust(placeNow, ` (${Math.min(opened - closed - byExits, Math.abs(amt))})`));
  if (late()) return null;
  if (placeNow.length && Number(qty) > 0) {
    // Each new client order id is recorded before it's sent, so if the service stops before the answer is recorded, the
    // next pass reads it back (and a copy's close cancels it) rather than taking it for one never sent (#264 review).
    // Recorded just before its own hand-off (below), not before the hold and the reads: its time to settle
    // (ATTEMPT_SETTLE_MS) then covers the whole time the signing service may still send it (#264 review 8).
    const attempt = type => db.query(`UPDATE aster_auto_intents SET result = COALESCE(result, '[]'::jsonb) || $2::jsonb WHERE id = $1`,
      [r.id, JSON.stringify([{ exit: type, clientOrderId: cids[type], attempt: true, at: Date.now() }])]);
    try {
      // Signed only while the grant is still on, held until they're placed: a revoke meanwhile waits (#264 review).
      // The exits are read again just before (one may have filled more since), and each request is sent only while the
      // grant is still held (#264 review).
      // The position is read again there too, and what else traded in the market: closed and opened again on the same
      // side since the first reads, it's another position, and these exits aren't placed on it (#264 review).
      const h = await whileGrantOn(r.grant_id, async alive => {
        // The position and what else traded in the market, read before each exit (the second too): one closed and opened
        // again on the same side while the first was placed is another position, and no exit is placed on it (#264
        // review 8).
        let held;
        // A read here that fails, refused or not, refused no exit: it's tried again next pass, never taken for one
        // refused (#264 review 9).
        const reading = f => async () => { try { return await f(); } catch (err) { err.beforeSend = true; throw err; } };
        const same = reading(async () => {
          const seen = await readExits(g, r.symbol, [...past, ...results], purpose, { stopAt }); // their Aster ids: their own fills aren't the user's
          beat(stopAt);
          const p = await positionOf(g, r.symbol, purpose);
          held = Number(p?.positionAmt || 0);
          if (!held || (held > 0) !== buy) return { gone: true };
          if (await reducedElsewhere(seen)) return { reduced: true };
          return null;
        });
        // Read once more after those reads, and sized from that: one that filled during them is counted (#264 review).
        // Sized again before each exit, the ones placed this pass included: one that fills while the next is sent leaves
        // that one only what's still the copy's, or nothing (#264 review).
        const sized = reading(async () => {
          const now = await readExits(g, r.symbol, [...past, ...results], purpose, { stopAt });
          const took = now.reduce((a, { st }) => a + (Number(st?.executedQty) || 0), 0);
          const raw = Math.min(opened - closed - took, Math.abs(held));
          const q = A.toStep(raw, m.step);
          if (now.some(({ st }) => st?.status === 'FILLED') || !(raw > opened * 1e-9)) return null;
          return Number(q) > 0 ? q : { dust: true }; // some left, under the lot size (#264 review 8)
        });
        for (const type of placeNow) {
          if (late()) return { late: true }; // the rest next pass (#268 review 3)
          const changed = await same();
          if (changed) return { ...changed, after: results.some(y => y.orderId && !y.read_back) };
          const q = await sized();
          if (!q) return { spent: true };
          if (q.dust) return { dust: placeNow.filter(t => !results.some(y => y.exit === t && y.orderId && !y.read_back)) };
          await attempt(type);
          await placeExits(g, r, m, { types: [type], qty: q, avg, liq, results, purpose, triggers, cids, before: alive, notes: placedNotes });
        }
        return {};
      });
      if (h.ended) return handBack(x => left(x, 'automatic trading ended for this account first'));
      if (h.out.late) return recordExits(r, results, placedNotes.length ? placedNotes.join(' ') : null, false);
      // Changed after one exit was placed this pass: that one stays (reduce-only), and the user is told to check it.
      const changedNote = h.out.after ? [...placedNotes, `Its ${exitNames(placeNow.filter(t => results.some(y => y.exit === t && y.orderId && !y.read_back)))} was placed, but the position changed while the rest was being placed: check on the Aster page that it still matches what you hold, and cancel it if not.`] : [];
      if (h.out.gone) return handBack(x => `The position was closed before its ${exitNames(x)} was placed: none is needed now.`, changedNote);
      if (h.out.reduced) return handBack(reducedNote, changedNote);
      if (h.out.dust) return handBack(x => dust(x.filter(t => h.out.dust.includes(t))), placedNotes);
      if (h.out.spent) {
        // One placed this pass (and its note, a stop-loss brought inside the liquidation) may be what closed it.
        const unplaced = x => x.filter(t => !results.some(y => y.exit === t && y.orderId && !y.read_back));
        return handBack(x => (unplaced(x).length ? `The position's own stop-loss or take-profit closed it before its ${exitNames(unplaced(x))} was placed: none is needed now.` : null), placedNotes);
      }
      notes.push(...placedNotes);
    } catch (err) {
      // No answer, or a read before a send that failed: next pass, keeping what was placed. Only an exit's own send refused
      // is told to the user as not placed (#264 review 9).
      if (err.beforeSend || (!(err instanceof AutoRefused) && !err.isAster && !(err instanceof relay.RelayRefused))) {
        await recordExits(r, results, placedNotes.length ? placedNotes.join(' ') : null, false);
        throw err;
      }
      notes.push(...placedNotes);
      notes.push(left(placeNow.filter(type => missingExits(r, results).includes(type)), err.message));
    }
  }
  const placed = placeNow.filter(type => results.some(x => x.exit === type && x.orderId && !x.read_back));
  if (placed.length) notes.unshift(`Its ${exitNames(placed)} ${placed.length > 1 ? 'were' : 'was'} placed after a delay.`);
  // A stop-loss placed before, brought in: its note is kept when only the take-profit is placed now (#264 review).
  const slBefore = !placeNow.includes('STOP_MARKET') && past.find(x => x.exit === 'STOP_MARKET' && x.orderId && x.liq_note);
  if (slBefore) notes.push(slBefore.liq_note);
  const refused = results.filter(x => x.not_placed);
  if (refused.length) notes.push(left(refused.map(x => x.exit), refused.map(x => x.error).join('; ')));
  for (const type of passed) notes.push(`The price (${m.mark}) passed its ${EXIT_NAME[type]} (${triggers[type].stopPrice}) before it could be placed, so it wasn't: close or protect the position on the Aster page.`);
  // All of them found placed though their answers were lost: the note that they're being placed is replaced (#264 review).
  const found = results.filter(x => x.read_back && !x.not_placed).map(x => x.exit);
  if (!notes.length && found.length) notes.push(`Its ${exitNames(found)} ${found.length > 1 ? 'are' : 'is'} placed: Aster took ${found.length > 1 ? 'them' : 'it'} though the answer was lost.`);
  return finish(notes.join(' ') || null);
}

// How an exit named in a close's results (exitName: Aster's order id, or its client order id) is named to Aster again.
const refOfName = n => (/^\d+$/.test(String(n)) ? { orderId: String(n) } : { origClientOrderId: String(n) });

/**
 * A copy's close whose stop-loss or take-profit couldn't be cancelled: the cancel is sent again (one already gone is
 * harmless), nothing signed once the grant has ended, waiting while RektBull has paused automatic trading, for up to
 * EXITS_GIVE_UP_MS (AS2-2); the user was told already.
 */
async function retryCancels(r, { stopAt = Date.now() + SWEEP_MS } = {}) {
  const past = Array.isArray(r.result) ? r.result : [];
  const results = [];
  // What the user is told now takes the place of the warning given before, keeping the rest (a read-back's note, a
  // close of the rest) (#268 review 7).
  const finish = message => recordExits(r, results, message, true, cancelLeftWarning(r));
  // A full close read back whose copy's exits weren't looked for yet (the service stopped first): done now, as when it
  // closed (#264 review); with no key to read them with for EXITS_GIVE_UP_MS, the user is told.
  if (past.some(x => x.sweep) && !past.some(x => x.swept)) {
    // Within the same 30 minutes as any cancel of a copy's exits: after them, nothing is sent, and the user is told
    // (#264 review 6).
    if (Date.now() - new Date(r.exits_missing_since).getTime() <= EXITS_GIVE_UP_MS) {
      // One left unfinished for want of time (partial) waits while RektBull has paused automatic trading, as the cancels
      // below do: the user was told already (#268 review).
      if (past.some(x => x.partial) && await mayNotSign(r.grant_id) === PAUSED) return null;
      const reader = await readerFor(r.grant_id);
      // The 30 minutes checked again just before each cancel is handed over, not only here (#264 review 8).
      return reader ? afterClosed(r, reader, { until: new Date(r.exits_missing_since).getTime() + EXITS_GIVE_UP_MS, stopAt }) : null;
    }
    const which = r.close_of ? 'The copy was closed, but whether its stop-loss or take-profit' : `Your ${r.symbol} position was closed, but whether a stop-loss or take-profit RektBull placed on it`;
    return finish(`${which} is still resting couldn't be checked within ${EXITS_GIVE_UP_MS / 60000} minutes: cancel it on the Aster page if it is, or it could close ${couldClose(r)}.`);
  }
  const done = new Set(past.flatMap(x => x.cancelled || []).map(String));
  const left = [...new Set(past.flatMap(x => x.not_cancelled || []).map(String))].filter(n => !done.has(n));
  if (!left.length) return finish(null);
  const giveUp = () => finish(cantCancel(r));
  if (Date.now() - new Date(r.exits_missing_since).getTime() > EXITS_GIVE_UP_MS) return giveUp();
  const why = await mayNotSign(r.grant_id);
  if (why === PAUSED) return null; // tried again once the pause ends
  if (why) return giveUp();
  const { rows: [g] } = await db.query('SELECT * FROM aster_auto_grants WHERE id = $1', [r.grant_id]);
  const fresh = freshNames(await exitsOf(r)); // a retry's exit that may still arrive is cancelled again until it can't
  const until = new Date(r.exits_missing_since).getTime() + EXITS_GIVE_UP_MS;
  const h = await whileGrantOn(r.grant_id, alive => cancelExits(left.map(refOfName), r, g, `exits:${r.id}`.slice(0, 80), results, { fresh, before: inTime(until, alive), stopAt }));
  if (h.ended) return giveUp();
  // Still resting, or not tried for want of time this pass (#268 review): the next pass tries again.
  if (h.out || results.some(x => x.deferred?.length)) return recordExits(r, results, null, false);
  return finish(cancelledLate(r));
}

/**
 * Reads one order whose outcome is unknown from Aster, by its client id (the intent's id), and records what it did: the
 * row as it is now, with `why` while it's still unknown. One Aster has no record of NEVER_PLACED_MS on was never placed.
 */
async function settle(r) {
  const g = await readerFor(r.grant_id);
  if (!g) return { ...r, why: 'no automatic-trading grant of this Aster account is on to read it with' };
  let o;
  try { o = await call(g, 'queryOrder', { symbol: r.symbol, origClientOrderId: r.id }, `reconcile:${r.id}`); } catch (err) {
    if (err.asterCode === -2013 && Date.now() - new Date(r.finished_at).getTime() > NEVER_PLACED_MS) { // "Order does not exist"
      const { rows: [u] } = await db.query(`UPDATE aster_auto_intents SET status = 'failed', filled_usd = 0, error = 'Aster has no record of this order: it was never placed.' WHERE id = $1 AND status = 'unknown' RETURNING *`, [r.id]);
      return u || (await db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [r.id])).rows[0];
    }
    return { ...r, why: err.asterCode === -2013 ? 'Aster doesn\'t show it yet' : err.message };
  }
  if (!SETTLED.has(o?.status)) return { ...r, why: 'it isn\'t settled yet' };
  const usd = Math.round(filledOf(o) * 100) / 100;
  // An open that filled without its stop-loss and take-profit (they're placed only once its answer comes): placed now
  // by the next passes (restoreExits), which read back by client order id any that were (AS2-1).
  const exitsDue = Number(o.executedQty) > 0 && r.side !== 'close' && missingExits(r, r.result).length > 0;
  const note = exitsDue ? ` ${EXITS_PENDING}` : '';
  // A direct close too, once it closed the whole position it read (coversOf): its automatic opens' exits are cancelled.
  const fullClose = (!!r.close_of || !!coversOf(r.result)) && Number(o.executedQty) > 0 && Number(o.executedQty) >= Number(o.origQty);
  // Recorded together with the close of the rest, when only part of a copy closed (its exits kept): both or neither.
  const u = await db.tx(async c => {
    // Aster's order replaces what was kept of it, but its stop-loss and take-profit (placed before its answer was lost) stay.
    const { rows: [d] } = await c.query(`UPDATE aster_auto_intents SET status = 'done', filled_usd = $2, error = $4,
       result = $3::jsonb || COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(result, '[]'::jsonb)) e WHERE e ? 'exit'), '[]'::jsonb),
       exits_missing_since = CASE WHEN $5 OR $6 THEN now() END
       WHERE id = $1 AND status = 'unknown' RETURNING *`,
      // A copy's close that filled in full: marked (sweep) in the same write, so if the service stops before its copy's
      // exits are cancelled below, the next passes do it (retryCancels) (#264 review).
      [r.id, usd, JSON.stringify([{ ...o, reconciled: true }, ...(fullClose ? [{ exit: true, sweep: true }] : [])]), `Its answer was lost; Aster shows it ${o.status}.${note}`, exitsDue, fullClose]);
    if (!d || !r.close_of || !(Number(o.executedQty) < Number(o.origQty))) return d;
    const w = await closeRest(d, `Aster closed ${Number(o.executedQty)} of the copy's ${Number(o.origQty)} ${r.symbol}`, c);
    return (await c.query('UPDATE aster_auto_intents SET error = $2 WHERE id = $1 RETURNING *', [d.id, `${d.error} ${w}`])).rows[0];
  });
  // A copy's close that filled in full, read back here: its copy's stop-loss and take-profit are cancelled now, as
  // execute() does when the answer comes back. A direct close's are left to the pass's recovery, after the queued closes
  // (restoreExits; marked in the write above), as execute() leaves them (#268 review).
  if (u && fullClose && r.close_of) return afterClosed(u, g);
  return u || (await db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [r.id])).rows[0];
}

/**
 * Why RektBull may not sign for a grant now, outside a queued order (a read-back's cancels): the grant has ended (the
 * user stopped automatic trading, or it lapsed) or automatic trading is paused by RektBull. Null when it may.
 */
async function mayNotSign(grantId) {
  const { rows: [g] } = await db.query(`SELECT 1 FROM aster_auto_grants WHERE id = $1 AND status = 'active' AND valid_until > now()`, [grantId]);
  if (!g) return 'automatic trading has ended for this account';
  if (await stops.isStopped('auto_trading')) return PAUSED;
  return null;
}
const PAUSED = 'automatic trading is paused by RektBull';

/** Whether a copy's close is for the Aster account (wallet) its copy was opened in: only there are its exits cancelled. */
async function sameAccount(intent, g) {
  const { rows: [o] } = await db.query(
    `SELECT og.wallet FROM aster_auto_intents i JOIN aster_auto_grants og ON og.id = i.grant_id WHERE i.id = $1 AND i.account_id = $2`, [intent.close_of, intent.account_id]);
  return !!o && o.wallet === g.wallet;
}

/**
 * A copy's close that ends without closing anything (nothing left of the copy, or no position): failed, and marked
 * (exits_missing_since, a sweep entry) in the same write, then its copy's exits still resting are cancelled
 * (afterClosed); if the service stops first, the next passes do it (retryCancels, #264 review).
 */
async function failSweeping(intent, g, message) {
  const { rows: [u] } = await db.query(
    `UPDATE aster_auto_intents SET status = 'failed', error = $2, finished_at = now(), result = COALESCE(result, '[]'::jsonb) || $3::jsonb,
       exits_missing_since = now() WHERE id = $1 RETURNING *`, [intent.id, message, JSON.stringify([{ exit: true, sweep: true }])]);
  logger.info('automatic Aster order refused', { intent: intent.id, reason: message });
  return u ? afterClosed(u, g) : null;
}

/**
 * A hold's check before a cancel is handed over that also holds a deadline (ms): past it, nothing is sent (the cancel
 * counts as not done, and the next pass tells the user), however long the reads before took (#264 review 8).
 */
const inTime = (until, alive) => async () => {
  if (Date.now() > until) throw new Error(`RektBull's ${EXITS_GIVE_UP_MS / 60000} minutes to cancel it ran out`);
  // A pause that lands while the cancels are going out stops the rest: they wait for it to end (#268 review 6).
  if (await stops.isStopped('auto_trading')) throw new Error(PAUSED);
  await alive();
};

/**
 * What was recorded of the exits a close leaves to cancel: a copy's close, its copy's open's; a direct close that took the
 * whole position, those of the automatic opens of that account on that side of it that filled before it read the
 * position (coversOf), for the same wallet, since the last direct close for that wallet that swept them (#268 review; at
 * most DIRECT_SWEEP_OPENS of them, the latest). Each exit's entries, one list.
 */
async function exitsOf(row) {
  const list = rows => rows.flatMap(o => (Array.isArray(o.result) ? o.result : []));
  if (row.close_of) return list((await db.query('SELECT result FROM aster_auto_intents WHERE id = $1', [row.close_of])).rows);
  const covers = coversOf(row.result);
  if (!covers) return [];
  const { rows } = await db.query(
    `WITH last AS (
       SELECT max((e->'covers'->>'before')::timestamptz) AS at FROM aster_auto_intents p,
            jsonb_array_elements(CASE WHEN jsonb_typeof(p.result) = 'array' THEN p.result ELSE '[]'::jsonb END) e
        WHERE p.account_id = $1 AND p.symbol = $2 AND p.side = 'close' AND p.close_of IS NULL AND p.id <> $6 AND p.status = 'done'
          AND p.grant_id IN (SELECT id FROM aster_auto_grants WHERE wallet = (SELECT wallet FROM aster_auto_grants WHERE id = $5))
          AND p.result @> '[{"swept": true}]' AND e->'covers'->>'side' = $3
          AND (e->'covers'->>'before')::timestamptz < $4)
     SELECT i.result FROM aster_auto_intents i JOIN aster_auto_grants og ON og.id = i.grant_id, last
      WHERE i.account_id = $1 AND i.symbol = $2 AND i.side = $3 AND i.status = 'done' AND i.finished_at < $4
        AND (last.at IS NULL OR i.finished_at >= last.at)
        AND og.wallet = (SELECT wallet FROM aster_auto_grants WHERE id = $5)
        -- Only opens with an exit recorded (by Aster's id or its client id, as hasExitRef): one that filled nothing placed
        -- none, and isn't let crowd an older one's out of the limit (#268 review 8).
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.result) = 'array' THEN i.result ELSE '[]'::jsonb END) x
                     WHERE COALESCE(x->>'exit', 'false') NOT IN ('false', '') AND COALESCE(x->>'orderId', x->>'clientOrderId', '') <> '')
      ORDER BY i.finished_at DESC LIMIT $7`,
    [row.account_id, row.symbol, covers.side, covers.before, row.grant_id, row.id, DIRECT_SWEEP_OPENS]);
  return list(rows);
}

/**
 * A close read back as closing all it was for (a copy's, or a direct close's of the whole position): cancels the resting
 * exits it leaves (exitsOf), and records a warning when one can't be.
 */
async function afterClosed(row, g, { until = Infinity, stopAt = Date.now() + SWEEP_MS } = {}) {
  const recorded = await exitsOf(row);
  const purpose = `reconcile:${row.id}`;
  const past = Array.isArray(row.result) ? row.result : [];
  // What an earlier go of this sweep already found gone, or cancelled, isn't read again (#268 review).
  const done = new Set(past.flatMap(x => [...(x.checked || []), ...(x.cancelled || [])]).map(String));
  const exits = [];
  const checked = []; // read as no longer resting (and not still on its way): done
  const seen = new Set(); // one recorded twice (by client and Aster's order id) is cancelled once
  let unread = false; // out of time before every exit was read: the rest next pass
  // Once one is found still resting, reading stops at half the time left, so its cancel gets the rest: each pass cancels
  // something rather than spending its time on reads (#268 review 5).
  const readBy = Date.now() + Math.max(0, stopAt - Date.now()) / 2;
  for (const x of recorded.filter(hasExitRef)) {
    const ref = exitRef(x);
    if (done.has(exitName(ref))) continue;
    if (Date.now() > (exits.length ? readBy : stopAt)) { unread = true; break; }
    // One that can't be read is taken as still resting: cancelling is safe, and a cancel that fails warns the user.
    const st = await exitState(g, row.symbol, ref, purpose).catch(() => null);
    if (st?.orderId !== undefined && st?.orderId !== null) {
      // Recorded twice (an attempt by its client id, then placed by Aster's id): cancelled once, and not marked done for
      // it, since it may still rest (#268 review 5). One an earlier go found gone or cancelled is done.
      if (seen.has(String(st.orderId))) continue;
      if (done.has(String(st.orderId))) { checked.push(exitName(ref)); continue; }
      seen.add(String(st.orderId));
    }
    if (!st?.status || ['NEW', 'PARTIALLY_FILLED'].includes(st.status) || inFlight(x, st)) exits.push(ref); // one still being sent too
    else checked.push(exitName(ref), ...(st.orderId !== undefined && st.orderId !== null ? [String(st.orderId)] : []));
  }
  const results = [...past, ...(checked.length ? [{ exit: true, checked }] : [])];
  // Swept once every exit was read, and each still resting was tried (not left for want of time).
  const finished = () => !unread && !results.slice(past.length).some(x => x.deferred?.length);
  if (!exits.length) {
    if (!finished()) {
      logger.warn('Aster close: its exits not all read back this pass', { intent: row.id });
      results.push({ exit: true, partial: true });
      return (await db.query(`UPDATE aster_auto_intents SET result = $2, exits_missing_since = COALESCE(exits_missing_since, now()) WHERE id = $1 RETURNING *`, [row.id, JSON.stringify(results)])).rows[0];
    }
    results.push({ exit: true, swept: true });
    // None left resting after an earlier go warned some couldn't be cancelled (the user cancelled them on Aster, say):
    // that warning gives way to saying so, and the rest is kept (#268 review 7).
    const warned = past.some(x => x.not_cancelled?.length);
    return (await db.query(`UPDATE aster_auto_intents SET result = $2, exits_missing_since = NULL,
       error = CASE WHEN $3::text IS NULL THEN error ELSE replace(error, $3::text, $4::text) END WHERE id = $1 RETURNING *`,
    [row.id, JSON.stringify(results), warned ? cancelLeftWarning(row) : null, warned ? exitsGone(row) : null])).rows[0];
  }
  const fresh = freshNames(recorded);
  let warning;
  let retry = true; // cancelled again by the next passes (restoreExits, AS2-2), but not once the grant has ended
  // Nothing is signed once the user has stopped automatic trading or while RektBull has paused it: the user is told.
  const why = await mayNotSign(row.grant_id);
  if (why) {
    results.push({ exit: true, not_cancelled: exits.map(exitName), error: why });
    retry = why === PAUSED;
    warning = retry ? cancelLeftWarning(row) : cantCancel(row);
  } else {
    // Sent only while the grant is still on, held until the cancels are: a revoke meanwhile waits (#264 review).
    let h;
    try {
      h = await whileGrantOn(row.grant_id, alive => cancelExits(exits, row, g, purpose, results, { fresh, before: inTime(until, alive), stopAt }));
    } catch (err) {
      results.push({ exit: true, not_cancelled: exits.map(exitName), error: err.message });
      warning = cancelLeftWarning(row);
    }
    if (h?.ended) {
      results.push({ exit: true, not_cancelled: exits.map(exitName), error: 'automatic trading has ended for this account' });
      retry = false;
      warning = cantCancel(row);
    } else if (h) warning = h.out;
  }
  // Not finished for want of time: kept to sweep again next pass (its 30 minutes still count), with what's done recorded.
  const more = retry && !finished();
  results.push(more ? { exit: true, partial: true } : { exit: true, swept: true });
  // Finished on a later go after an earlier one warned that some couldn't be cancelled: that warning is replaced by what
  // happened, and nothing else the user was told is (#268 review 6).
  const late = !warning && !more && past.some(x => x.not_cancelled?.length) ? [cancelLeftWarning(row), cancelledLate(row)] : [null, null];
  const { rows: [u] } = await db.query(`UPDATE aster_auto_intents SET result = $2,
     error = CASE WHEN $3::text IS NOT NULL THEN concat_ws(' ', error, $3::text) WHEN $5::text IS NOT NULL THEN replace(error, $5::text, $6::text) ELSE error END,
     exits_missing_since = CASE WHEN $4 THEN COALESCE(exits_missing_since, now()) END WHERE id = $1 RETURNING *`,
    [row.id, JSON.stringify(results), warning, (!!warning && retry) || more, ...late]);
  return u;
}

/**
 * The grant whose key reads an order back (Aster's reads are signed): its own, until the pass after it ends shreds it;
 * otherwise the account's grant that's on now for the same Aster account (Aster answers any key the account approved).
 * null when neither is: its orders still unknown wait for the next grant, counted at their full amount meanwhile.
 */
async function readerFor(grantId) {
  const { rows: [g] } = await db.query(
    `SELECT g.*, (k.disabled_at IS NULL AND (k.status = 'granted' OR (k.status = 'ended' AND k.reads_until > now()))) AS key_live
     FROM aster_auto_grants g JOIN aster_agent_keys k ON k.id = g.agent_key_id WHERE g.id = $1`, [grantId]);
  if (!g) return null;
  if (g.key_live && g.status === 'active') return g;
  // A grant of the same Aster account that's on comes before an ended grant's key in its hour of reads: Aster may no
  // longer list that key as the account's (#247 review).
  const { rows: [now] } = await db.query(`SELECT * FROM aster_auto_grants WHERE account_id = $1 AND wallet = $2 AND status = 'active' AND valid_until > now() LIMIT 1`, [g.account_id, g.wallet]);
  return now || (g.key_live ? g : null);
}

/**
 * Orders whose outcome is unknown, read back from Aster a little after: with their own grant's key (while it's on, or for
 * the hour an ended grant's key still reads), or with another grant of that Aster account that's on.
 */
async function reconcile() {
  const { rows } = await db.query(
    `SELECT i.* FROM aster_auto_intents i JOIN aster_auto_grants g ON g.id = i.grant_id
     WHERE i.status = 'unknown' AND i.finished_at < now() - make_interval(secs => $1)
       AND (EXISTS (SELECT 1 FROM aster_agent_keys k WHERE k.id = g.agent_key_id AND k.disabled_at IS NULL
                    AND (k.status = 'granted' OR (k.status = 'ended' AND k.reads_until > now())))
         OR EXISTS (SELECT 1 FROM aster_auto_grants a WHERE a.account_id = g.account_id AND a.wallet = g.wallet AND a.status = 'active' AND a.valid_until > now()))
     ORDER BY random() LIMIT 10`, [RECONCILE_AFTER_MS / 1000]);
  // In random order: ten that can't be read yet never hold up the rest.
  for (const r of rows) {
    try {
      await settle(r);
    } catch (err) {
      logger.warn('automatic Aster order not reconciled yet', { intent: r.id, error: err.message });
    }
  }
}

const followActive = async (id, c = db, held = '') => (await c.query(`SELECT 1 FROM hl_copy_follows WHERE id = $1 AND status = 'active' ${fixed(held, ['', 'FOR SHARE'])}`, [id])).rows.length > 0;

/**
 * Why the grant (or the copy's follow), read again now, no longer lets this opening go ahead, or null. With `c`, a
 * transaction's client, the rows read are held (FOR SHARE) until it ends: see withGrantHeld.
 */
async function grantRefusal(g, m, intent, c = null) {
  const q = c || db; const held = c ? 'FOR SHARE' : '';
  // The grant first, then the follow: the order a wallet change ends them in (auth/walletChange.js), so the two never
  // wait for each other (#216 review).
  const { rows: [now] } = await q.query(`SELECT status, valid_until, opt_ins FROM aster_auto_grants WHERE id = $1 ${fixed(held, ['', 'FOR SHARE'])}`, [g.id]);
  if (intent.follow_id && !(await followActive(intent.follow_id, q, held))) return 'Not opened: you stopped copying this trader. Nothing was sent.';
  if (!now || now.status !== 'active' || new Date(now.valid_until).getTime() < Date.now() + 30000) return 'The automatic-trading grant ended before this was sent. Nothing was sent.';
  const still = marketRefusal(m, now.opt_ins || []);
  return still ? `Not opened: automatic trading doesn't open positions in ${intent.symbol} now (${still}). Nothing was sent.` : null;
}

/**
 * Runs fn() once the grant (and the copy's follow) read again now still let this opening go ahead, with both rows held
 * FOR SHARE until fn returns: the order and its stop-loss and take-profit are placed (OPEN_ITEMS 9). A revoke, a follow
 * stopped or a wallet change that lands meanwhile waits for that one opening, and nothing is placed once it has. The
 * refusal, or null and fn's own result: { refused } or { out }.
 */
const withGrantHeld = (g, m, intent, fn) => db.holdTx(async (c, alive) => { // from the hold pool: see db.holdTx
  const refused = await grantRefusal(g, m, intent, c);
  return refused ? { refused } : { out: await fn(alive) };
});

/** Signs and sends one queued order. Every check is made again against the market as it is now. */
async function execute(row) {
  const { rows: [intent] } = await db.query(`UPDATE aster_auto_intents SET status = 'sending' WHERE id = $1 AND status = 'queued' RETURNING *`, [row.id]);
  if (!intent) return;
  const results = [];
  let inFlight = false; // the main order is on its way: a lost answer then leaves its outcome unknown, not failed
  let answered = false; // Aster said what the main order did: from here on, a failure to record it isn't a failed order
  let recorded = false;
  try {
    const { rows: [g] } = await db.query(`SELECT * FROM aster_auto_grants WHERE id = $1`, [intent.grant_id]);
    if (!g || g.status !== 'active' || new Date(g.valid_until).getTime() < Date.now() + 30000) return fail(intent, 'The automatic-trading grant ended before this was sent. Nothing was sent.');
    if (intent.close_of && Date.now() - new Date(intent.created_at).getTime() > COPY_CLOSE_WAIT_MS) return fail(intent, `Not sent: the copy couldn't be closed within ${COPY_CLOSE_WAIT_MS / 60000} minutes (${intent.error || 'see above'}). Close it on the Aster page.`);
    if (!intent.close_of && Date.now() - new Date(intent.created_at).getTime() > STALE_MS) return fail(intent, 'Not sent: it waited too long, and the price has moved since. Nothing was sent.');
    const m = await market(intent.symbol, { fresh: true }); // the prices as they are now, not a shared copy
    if (!m) return fail(intent, `${intent.symbol} isn't an Aster perp trading now. Nothing was sent.`);
    if (!(m.mark > 0) || !(m.index > 0)) return fail(intent, `Aster shows no mark or index price for ${intent.symbol} right now. Nothing was sent.`);
    if (Math.abs(m.mark - m.index) / m.index > band()) return fail(intent, `${intent.symbol}'s mark price (${m.mark}) and index price (${m.index}) are more than ${band() * 100}% apart, so the market may be off. Nothing was sent.`);
    const purpose = intent.id;
    const readAt = new Date(); // a direct close covers the automatic opens recorded as filled before this read (coversOf)
    const pos = await positionOf(g, intent.symbol, purpose);
    let feeCharged = null;
    let warning = null; // something the user must see on an order that otherwise went through
    let exitsMissing = false; // an open's exits still to place, or a copy's close's still to cancel: the next passes (restoreExits)
    let rest = null; // a copy's close that took only part of it: what the user is told as the rest is queued
    let sweepAfter = false; // a close that took all it was for: the exits it leaves cancelled after it's recorded (afterClosed)

    if (intent.side === 'close') {
      if (!pos) {
        // A copy's: what still rests of its exits (one a later pass placed, too) is cancelled, now or by the next passes.
        if (intent.close_of && await sameAccount(intent, g)) return void await failSweeping(intent, g, `There is no ${intent.symbol} position to close.`);
        return fail(intent, `There is no ${intent.symbol} position to close.`);
      }
      const amt = Number(pos.positionAmt);
      const buy = amt < 0;
      let qty = String(Math.abs(amt));
      let exits = [];
      if (intent.close_of) { // a copy's close: only what the copy itself opened, never the user's own position
        let c;
        try {
          c = await copiedQty(intent, pos, g, purpose);
        } catch (err) { // Aster couldn't be read: the close waits and is tried again, it isn't dropped
          c = { wait: `what the copy filled couldn't be read from Aster (${err.message})` };
        }
        if (c.wait) return later(intent, `Waiting: ${c.wait}. Nothing was sent yet; it's tried again shortly.`);
        if (c.none) {
          // What still rests of its exits is cancelled: marked in the same write that fails it, so a stop before the
          // cancel leaves the next passes to do it (#264 review).
          if (c.exits?.length || c.sweep) return void await failSweeping(intent, g, `Nothing to close: ${c.none}. Nothing was sent.`);
          return fail(intent, `Nothing to close: ${c.none}. Nothing was sent.`);
        }
        exits = c.exits;
        qty = A.toStep(c.qty, m.step);
        if (!(Number(qty) > 0)) return fail(intent, `What copying opened in ${intent.symbol} is smaller than Aster's smallest order. Nothing was sent.`);
      } else {
        // A direct close, of the whole position: once it closes all of it, the stop-losses and take-profits of the automatic
        // opens it closed (copies' and the user's own) are cancelled, as a copy's close cancels its copy's: left resting,
        // they could close part of a position the user opens later. What it covers is recorded before it's sent, so a
        // lost answer, or a stop while sending, still leaves it to the read-back (settle). A close is never held up by
        // that write: one that fails is logged, and the close goes on (its answer, or a lost one, still records it).
        results.push({ exit: true, covers: { side: amt > 0 ? 'long' : 'short', before: readAt.toISOString() } });
        await db.query('UPDATE aster_auto_intents SET result = $2 WHERE id = $1 AND status = \'sending\'', [intent.id, JSON.stringify(results)])
          .catch(err => logger.warn('direct Aster close: what it covers not recorded before sending', { intent: intent.id, error: err.message }));
      }
      // A position can always be closed, whatever is approved (relay.js): the fee only where it's due and approved.
      const fee = feeFor(intent, { close: true, profit: Number(pos.unRealizedProfit) > 0, approved: await approvedRate(g, purpose) });
      feeCharged = fee;
      inFlight = true;
      const sent = await call(g, 'order', { symbol: intent.symbol, side: buy ? 'BUY' : 'SELL', type: 'LIMIT', quantity: qty, price: limitPx(m.mark, buy, m.tick), timeInForce: 'IOC', reduceOnly: 'true', newClientOrderId: intent.id, newOrderRespType: 'RESULT', ...(fee || {}) }, purpose);
      const o = await settled(sent, intent, g, purpose);
      inFlight = false;
      if (!o) return unknown(intent, `Aster accepted the close but didn't say what filled (${sent?.status || 'no status'}).`, [...results, sent]);
      answered = true;
      results.push(o);
      if (intent.close_of && Number(o.executedQty) < Number(qty)) {
        // Only part of the copy closed: its stop-loss and take-profit stay (they protect the rest), and the rest is sent
        // again, queued in the same transaction that records this close (below).
        rest = `Aster closed ${Number(o.executedQty)} of the copy's ${qty} ${intent.symbol}`;
      } else if (exits.length || (!intent.close_of && Number(o.executedQty) >= Number(qty))) {
        // Closed in full (a copy, or the whole position): the resting exits it leaves are cancelled once the close is
        // recorded with its sweep marker, so a stop before the cancels leaves the next passes to do them (#264 review).
        // A direct close that took only part of the position leaves them: they protect what's left.
        sweepAfter = true;
      }
    } else {
      // The signing service holds opens to the terms it has: until it has the grant's latest, nothing new is opened.
      if (!g.terms_delivered_at) return fail(intent, 'Not opened: RektBull\'s signing service doesn\'t have your latest terms. Sign them again on the Aster page. Nothing was sent.');
      const refusal = marketRefusal(m, g.opt_ins || []);
      if (refusal) return fail(intent, `Not opened: automatic trading doesn't open positions in ${intent.symbol} now (${refusal}). Nothing was sent.`);
      // A pause made after this was queued holds for it too (closes are never paused).
      if (await services.isPaused('aster') || (intent.follow_id && await services.isPaused('perps_copy'))) return fail(intent, 'Not opened: RektBull paused this for now. Nothing was sent.');
      // The 24-hour limit again, against what was sent or may have filled since it was queued (one sender at a time).
      const used = await usedToday(intent.account_id, { except: intent.id, statuses: SENT });
      if (used + Number(intent.size_usd) > Number(g.max_day_usd)) return fail(intent, `Not opened: it would make $${used + Number(intent.size_usd)} in 24 hours, over your $${Number(g.max_day_usd)} a day. Nothing was sent.`);
      // Where the user was last seen: RektBull's servers send this, so the venue can't check it. Closing always works.
      const where = require('../compliance/regions').placeBlocked(g.country, ['aster', 'aster_auto']);
      if (where) return fail(intent, `Not opened: ${where}. Nothing was sent; closing positions still works.`);
      const buy = intent.side === 'long';
      if (pos && (Number(pos.positionAmt) > 0) !== buy) return fail(intent, `You hold a ${Number(pos.positionAmt) > 0 ? 'long' : 'short'} in ${intent.symbol}; an automatic ${intent.side} would close or flip it. Close it first. Nothing was sent.`);
      if (pos && String(pos.marginType).toLowerCase() !== 'isolated') return fail(intent, `You hold a cross-margin ${intent.symbol} position; automatic trading only uses isolated margin. Nothing was sent.`);
      if (pos && Number(pos.leverage) > g.max_leverage) return fail(intent, `Your ${intent.symbol} position uses ${pos.leverage}x, over your grant's ${g.max_leverage}x. Nothing was sent.`);
      const fee = feeFor(intent, { close: false });
      if (fee) {
        const approved = await approvedRate(g, purpose);
        const need = decided(intent) ? Number(relay.decidedRates().profitClose) : Number(relay.builder().rate);
        if (approved < need) {
          return fail(intent, decided(intent)
            ? `RektBull's fees on the trades it decides (${pctOf(relay.decidedRates().open)} to open, ${pctOf(relay.decidedRates().profitClose)} to close at a profit) aren't approved on this Aster account. Approve them on the Aster page. Nothing was sent.`
            : `RektBull's ${pctOf(relay.builder().rate)} fee isn't approved on this Aster account. Approve it on the Aster page. Nothing was sent.`);
        }
      }
      feeCharged = fee;
      // The grant as it is now, not as it was read above (a revoke, a replacement or a market risk turned off since):
      // before the symbol's margin and leverage are set, and again just before the order is sent.
      let refused = await grantRefusal(g, m, intent);
      if (refused) return fail(intent, refused);
      if (!pos) {
        await call(g, 'marginType', { symbol: intent.symbol, marginType: 'ISOLATED' }, purpose).catch(err => { if (err.asterCode !== -4046) throw err; }); // -4046: already isolated
        await call(g, 'leverage', { symbol: intent.symbol, leverage: String(intent.leverage) }, purpose);
      }
      // Sized at what the signing service counts it at, so it's never over the amount: a buy at its limit (it fills there
      // or lower); a short at its limit over 1 - band, and the band above that (a sale fills at its limit or higher). The
      // signing service holds the user's signed per-trade and 24-hour amounts exactly.
      const px = limitPx(m.mark, buy, m.tick);
      const qty = openQty(intent.size_usd, px, buy, m.step);
      if (!(Number(qty) > 0) || (m.min_notional && Number(qty) * Number(px) < m.min_notional)) return fail(intent, `$${Number(intent.size_usd)} is less than the smallest ${intent.symbol} order on Aster. Nothing was sent.`);
      // The last read of the grant and the follow, held until the order and its exits are placed (withGrantHeld).
      const h = await withGrantHeld(g, m, intent, async alive => {
        // Sent by the signing service only while the grant (and follow) are still held (#216, #247 reviews): checked just before
        // the signed open is sent (two steps: call() above), so a hold lost, and so maybe a revoke gone through, sends nothing.
        // Its stop-loss and take-profit, once it's placed, still are: they only protect it.
        // RESULT: Aster's answer then holds the IOC order's final state and what filled (its default, ACK, holds neither).
        const sent = await call(g, 'order', { symbol: intent.symbol, side: buy ? 'BUY' : 'SELL', type: 'LIMIT', quantity: qty, price: px, timeInForce: 'IOC', newClientOrderId: intent.id, newOrderRespType: 'RESULT', ...(fee || {}) }, purpose,
          { before: async () => { await alive(); inFlight = true; } });
        const o = await settled(sent, intent, g, purpose);
        // Unresolved: inFlight stays set, so it's recorded as unknown (#216 review).
        if (!o) return { unknown: `Aster accepted the order but didn't say what filled (${sent?.status || 'no status'}), so no stop-loss or take-profit was placed.`, sent };
        inFlight = false;
        answered = true;
        results.push(o);
        const got = Number(o?.executedQty || 0); const avg = Number(o?.avgPrice || 0);
        if (got > 0 && avg > 0 && exitTypes(intent).length) {
          // The position's liquidation price as Aster shows it now: a stop-loss it would always come before is brought in
          // (AS2-4). Unread, the stop is placed as asked. What isn't placed now is placed by the next passes
          // (restoreExits), which read back by client order id what was (AS2-1).
          // Read only for a stop-loss, and for at most LIQ_READ_MS, so the exits aren't held up by it (#264 review).
          const liq = exitTypes(intent).includes('STOP_MARKET') ? await liqOf(g, intent.symbol, purpose) : null;
          const notes = []; // a stop-loss's note, kept though a take-profit after it fails (#264 review)
          try {
            await placeExits(g, intent, m, { types: exitTypes(intent), qty: String(got), avg, liq, results, purpose, notes });
          } catch (err) {
            results.push({ exit: true, error: `The stop-loss or take-profit couldn't be placed yet: ${err.message}.` });
          }
          if (notes.length) warning = notes.join(' ');
          if (missingExits(intent, results).length) {
            exitsMissing = true;
            warning = warning ? `${warning} ${EXITS_PENDING}` : EXITS_PENDING;
          }
        }
        return null;
      });
      if (h.refused) return fail(intent, h.refused);
      if (h.out?.unknown) return unknown(intent, h.out.unknown, [h.out.sent]);
    }
    const filled = filledOf(results.find(x => !x.exit));
    let doneRow;
    await db.tx(async c => {
      if (rest) warning = await closeRest(intent, rest, c);
      ({ rows: [doneRow] } = await c.query(`UPDATE aster_auto_intents SET status = 'done', result = $2, filled_usd = $3, error = $4, finished_at = now(),
         exits_missing_since = CASE WHEN $5 THEN now() END WHERE id = $1 RETURNING *`,
        [intent.id, JSON.stringify(sweepAfter ? [...results, { exit: true, sweep: true }] : results), Math.round(filled * 100) / 100, warning, exitsMissing || sweepAfter]));
    });
    recorded = true;
    // A copy's exits are cancelled now; a direct close's (it may cover many opens) by this pass's recovery, after the
    // queued closes, so they never hold up a close queued behind it (#268 review).
    if (sweepAfter && doneRow && intent.close_of) await afterClosed(doneRow, g);
    logger.info('automatic Aster order sent', { intent: intent.id, filled_usd: filled, fee: feeCharged?.feeRate || null });
  } catch (err) {
    // Aster's own refusal (an error code, HTTP 4xx) or the relay's means nothing was placed; anything else may have been.
    if (inFlight && !(err instanceof AutoRefused) && !(err instanceof relay.RelayRefused) && !(err.isAster && err.status === 400)) {
      return unknown(intent, `No clear answer from Aster (${err.message}).`, results);
    }
    // Recorded already: what failed came after (it's logged, and the order stands as recorded).
    if (recorded) return logger.error('automatic Aster order recorded, then failed', { intent: intent.id, error: err.message });
    // Answered, but not recorded: read back from Aster like a lost answer, never taken as not sent.
    if (answered) return unknown(intent, `It was sent, but its result couldn't be recorded (${err.message}).`, results);
    await fail(intent, err instanceof AutoRefused || err.isAster || err instanceof relay.RelayRefused ? err.message : `Not sent: ${err.message}`);
  }
}

/** One pass of the trade service: end lapsed grants, honour the emergency stop, send what's queued. */
async function tick() {
  if (!env.asterAutoEnabled) {
    // Switched off: nothing is sent, but the keys of grants that ended are still shredded.
    await keys.retire().catch(err => logger.error('aster agent keys not retired yet', { error: err.message }));
    return;
  }
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return;
    let retiring = null;
    try {
      await db.query(`UPDATE aster_auto_grants SET status = 'expired', ended_at = now() WHERE status = 'active' AND valid_until <= now()`);
      // Sent when a service stopped: unknown, never sent again, and counted at its full amount until Aster says.
      // A copy's close told, in the same write, which of its orders may still rest (#264 review 8).
      // So is a direct close that had recorded what it covers (coversOf) before it was sent.
      const [pre, post] = closeExitsNote('\u0000').split('\u0000');
      const [dPre, dPost] = directExitsNote('\u0000').split('\u0000');
      await db.query(`UPDATE aster_auto_intents SET status = 'unknown', error = 'The trade service stopped while sending this; RektBull is checking with Aster. Check your positions on the Aster page.'
         || CASE WHEN close_of IS NOT NULL THEN $1 || symbol || $2
                 WHEN jsonb_typeof(result) = 'array' AND result @> '[{"exit": true, "covers": {}}]' THEN $3 || symbol || $4 ELSE '' END,
         finished_at = now() WHERE status = 'sending' AND created_at < now() - interval '10 minutes'`, [pre, post, dPre, dPost]);
      await reconcile();
      const stopped = await stops.isStopped('auto_trading');
      const sendQueued = async which => {
        // Orders never tried first: a copy's close waiting to be sized (tried_at) never holds up the rest.
        const { rows } = await db.query(`SELECT * FROM aster_auto_intents WHERE status = 'queued' ${fixed(which, ["AND side = 'close'", "AND side <> 'close'"])} ORDER BY tried_at NULLS FIRST, created_at LIMIT 10`);
        for (const i of rows) await (i.side === 'close' ? usage.protective(() => execute(i)) : execute(i)).catch(err => logger.error('automatic Aster order failed', { intent: i.id, error: err.message }));
      };
      // Queued closes before the recovery below, which can take a while: a direct close or a copy's is never held up
      // past its time by other accounts' exits being placed or cancelled (#264 review 8).
      if (!stopped) await sendQueued("AND side = 'close'");
      await restoreExits(); // an open's missing exits placed, a close's leftover ones cancelled (AS2-1, AS2-2)
      // Then the keys of grants that ended, and of keys left unapproved, are shredded (after the read-backs above, which
      // an ended grant's key may still make until now), alongside the work below: awaited before the pass ends, and one
      // that fails is tried next pass.
      retiring = keys.retire().catch(err => logger.error('aster agent keys not retired yet', { error: err.message }));
      if (stopped || await stops.isStopped('auto_trading')) {
        await db.query(`UPDATE aster_auto_intents SET status = 'cancelled', error = 'Cancelled: automatic trading was paused by RektBull. Nothing was sent.', finished_at = now() WHERE status = 'queued'`);
        return;
      }
      await sendQueued("AND side <> 'close'"); // closes queued since: the next pass, or sendNow
    } finally {
      await retiring;
      // Keys accounts asked for are made after the queued orders, so a slow make never holds those up.
      await keys.provision().catch(err => logger.error('aster agent keys not made yet', { error: err.message }));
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
  if (!env.asterAutoEnabled) return { skipped: 'off' };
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
      const { rows } = await db.query(`SELECT * FROM aster_auto_intents WHERE status = 'queued' AND tried_at IS NULL ORDER BY created_at LIMIT 10`);
      for (const i of rows) await (i.side === 'close' ? usage.protective(() => execute(i)) : execute(i)).catch(err => logger.error('automatic Aster order failed', { intent: i.id, error: err.message }));
      return { sent: rows.length };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

async function overview(account, { place } = {}) {
  if (place !== undefined) await db.query(`UPDATE aster_auto_grants SET country = $2, seen_at = now() WHERE account_id = $1 AND status = 'active'`, [account.id, place]);
  const [g, { rows }] = await Promise.all([
    db.query(`SELECT * FROM aster_auto_grants WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [account.id]),
    db.query(`SELECT * FROM aster_auto_intents WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50`, [account.id]),
  ]);
  const grantRow = g.rows[0] || null;
  let fee = null;
  if (grantRow?.status === 'active' && relay.builder() && !whyOff()) {
    // What's approved for RektBull's builder, read with RektBull's key (it can read the account it's approved for).
    fee = await approvedRate(grantRow, 'overview').then(rate => ({ approved_rate: String(rate), decided_approved: rate >= Number(relay.decidedRates().profitClose) }))
      .catch(err => ({ error: `What's approved couldn't be read: ${err.message}` }));
  }
  return { ...status(), grant: presentGrant(grantRow), used_24h_usd: grantRow ? await usedToday(account.id) : 0, fee_approval: fee, intents: rows.map(presentIntent) };
}

async function cancel(account, id) {
  const { rows } = await db.query(`UPDATE aster_auto_intents SET status = 'cancelled', finished_at = now() WHERE id = $1 AND account_id = $2 AND status = 'queued' RETURNING *`, [id, account.id]);
  if (!rows.length) no('Only a queued order can be cancelled.', 409, 'not_queued');
  return presentIntent(rows[0]);
}

module.exports = {
  MIN_ORDER_USD, AutoRefused, whyOff, status, checkTerms, activeGrant, grant, revoke, setTerms, queue, feeFor, execute, tick, sendNow, overview, cancel,
  positionOf, approvedRate, market, marketRefusal, optIns, limitPx, openQty, reconcile, restoreExits, _tradesSince: tradesSince, _exitTrigger: exitTrigger, ATTEMPT_SETTLE_MS,
};
