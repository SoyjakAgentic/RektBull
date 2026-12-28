/**
 * The signing service's rules for automatic trading on Aster (docs/ASTER.md, "Automatic and copy trading").
 *
 * Each grant has its own Aster key, made and kept sealed here (signer/keystore.js, venue 'aster'), which the user's
 * wallet approves on Aster (ApproveAgent "rektbull-auto": perps only, never spot or withdrawals, locked to RektBull's
 * own outbound address, at most 30 days) and signs terms for (public/aster-core.js). Aster holds the key to its
 * permissions and the IP lock; everything else is held here, on this service's own reads, never on the trade service's
 * word: the terms, that Aster shows the account approving this key, the market and its prices now, the account's margin
 * settings and position, the orders this service placed, and what it signed in 24 hours.
 *
 * This service signs and SENDS every Aster request for these keys (Aster accepts the key only from RektBull's outbound
 * address, which the signing service shares with the trade service: docs/DEPLOY.md), so it reads Aster's answers
 * itself, and the trade service never holds a signed request. What it signs, for the account its terms name:
 *   - reads of that account (positions, orders, trades, balance, its builder fee approvals and its agents);
 *   - an open: a limit order, immediate-or-cancel, within ASTER_AUTO_PRICE_BAND_BPS of the mark (the mark and the index
 *     agreeing), under the terms in force (market, thin markets, per trade, 24 hours), only with isolated margin and
 *     leverage within the terms' cap shown by Aster (or set by this service just before), never against a position the
 *     other way;
 *   - isolated margin, and leverage within the cap, for a market the terms cover, while they're in force;
 *   - a close: reduce-only, a limit order within the band, or a stop-loss or take-profit (Aster fills those at market
 *     once triggered); it needs no terms in force: stopping is never blocked;
 *   - a cancel of an order this service placed for the account, and of no other.
 * Each passes the relay's rules too (aster/relay.js, { auto: true }): no transfer or withdrawal is ever signed, and the
 * builder fee is RektBull's at its own rates only.
 */
const crypto = require('node:crypto');
const usage = require('../providers/usage');
const { ethers } = require('ethers');
const env = require('../config/env');
const logger = require('../config/logger');
const aster = require('../providers/aster');
const markets = require('../aster/markets');
const relay = require('../aster/relay');
const A = require('../../public/aster-core.js');
const keystore = require('./keystore');
const asterTerms = require('./asterTerms');
const ledger = require('./ledger');

const ADDR = /^0x[0-9a-f]{40}$/;
const SYMBOL = /^[A-Z0-9]{2,20}$/;
// The signed amounts are held exactly; this is only floating point's last digit (a quantity times a price that make
// the cap exactly can come out a hair over it).
const FLOAT_EDGE = 1 + 1e-9;
// A request is sent to Aster within this long of reaching this service, and never after the time the trade service
// gave (send_by): after that the trade service may have stopped waiting and let go of the grant and follow it held,
// so a revoke or a stop may have gone through (signer/client.js waits 30 seconds; Aster's own answer, at most 10).
const SEND_WITHIN_MS = 15000;
/**
 * The client order id Aster sees for the trade service's id: derived here (#247 review), so no caller can name a client
 * id the user's own order holds (that takes a preimage of the hash), and the record of an order is this service's by
 * construction. Answers carry the trade service's id again (asTold), so it reads and cancels by its own id as before.
 */
const wireId = (account, id) => `rb${crypto.createHash('sha256').update(`rektbull-aster-order:${account}:${id}`).digest('hex').slice(0, 32)}`;
/** Aster's answer with the caller's client id back in place of the wire id it was sent with. */
const asTold = (answer, wire, id) => (answer && typeof answer === 'object' && !Array.isArray(answer) && answer.clientOrderId === wire ? { ...answer, clientOrderId: id } : answer);
const SETTINGS_MS = 10 * 60 * 1000; // margin settings this service set count this long for a market the account holds nothing in
const READS = new Set(['queryOrder', 'positions', 'openOrders', 'userTrades', 'balance', 'builders', 'agents']);
const WRITES = new Set(['order', 'cancel', 'leverage', 'marginType']);
// An IOC order's final states, in which executedQty and avgPrice are what filled.
const SETTLED = new Set(['FILLED', 'PARTIALLY_FILLED', 'EXPIRED', 'CANCELED', 'REJECTED']);
const STAND_IN_SIG = `0x${'00'.repeat(65)}`;

class SignRefused extends Error {
  constructor(message, status = 422, code = 'signer_refused', checks = [], extra = null) {
    super(message); this.status = status; this.code = code; this.checks = checks; if (extra) this.aster = extra;
  }
}
const no = (m, code = 'signer_refused', status = 422, checks = []) => { throw new SignRefused(m, status, code, checks); };

const lowerAddr = (v, what) => {
  const a = String(v || '').toLowerCase();
  if (!ADDR.test(a)) no(`${what} must be an address.`, 'bad_request', 400);
  return a;
};
const band = () => env.asterAutoPriceBandBps / 10000;
/** The price a short open counts at, from its sell limit (src/aster/auto.js sizes it the same way). */
const shortBasis = price => price * (1 + band()) / (1 - band());

/** Signs one request with the key (logged first, in the ledger's transaction `c`) and returns it as Aster takes it. */
async function signed(c, { row, account, agent, action, params, purpose, checks }) {
  const { msg } = A.agentRequest(params, { user: account, signer: agent, network: aster.network() });
  const t = A.agentTypedData(msg, aster.network());
  const digest = ethers.TypedDataEncoder.hash(t.domain, t.types, t.message);
  await c.query('INSERT INTO signer.aster_signatures (agent, account, digest, action, request, checks) VALUES ($1, $2, $3, $4, $5, $6)',
    [agent, account, digest, action, msg, checks?.length ? JSON.stringify(checks) : null]);
  await require('../trade/signers').logSignature(agent, digest, `aster:${String(purpose || action).slice(0, 80)}:${action}`);
  const wallet = await keystore.open(row, c).catch(err => no(err.message, err.code || 'agent_key', err.status || 503));
  return `${msg}&signature=${await wallet.signTypedData(t.domain, t.types, t.message)}`;
}

/**
 * Sends a signed request to Aster, once the key is still held (a shred that landed while this was signed stops it here).
 * Aster's own refusal is passed back as such (aster: its code and status: nothing was placed); no answer is an error
 * the trade service treats as an outcome to read back.
 */
async function sendOn(row, { action, signed: request, kind, sendBy = Infinity, openUntil = Infinity }) {
  const { rows: [still] } = await ledger.query('SELECT shredded_at FROM signer.agent_keys WHERE key_id = $1', [row.key_id]);
  if (!still || still.shredded_at) no('This grant\'s agent key was shredded.', 'agent_key_disabled', 409);
  await notEnded(row, action);
  // The times last, after every wait: nothing goes to Aster once the trade service has stopped waiting for it, and no
  // open once the user's terms have ended (#247 review).
  if (Date.now() > sendBy) no('Not sent: the trade service\'s time for it ran out while it was checked, so nothing went to Aster.', 'too_late', 409);
  if (Date.now() >= openUntil) no('Not sent: the user\'s terms for automatic Aster trading ended while it was checked, so nothing was opened.', 'terms_ended', 409);
  const a = relay.ACTIONS[action];
  try {
    return await aster.send({ method: a.method, path: a.path, signed: request, kind: kind || a.kind });
  } catch (err) {
    if (err.isAster && err.status < 500) throw new SignRefused(err.message, err.status === 409 ? 409 : 400, 'aster_refused', [], { code: err.asterCode ?? null, status: err.status });
    throw err;
  }
}

/**
 * Once the trade service says a grant ended (endKey), its key only reads, and only for READS_AFTER_END_MS: long enough to
 * read back how its last orders ended, then nothing (the trade service shreds it by then). Checked before signing and
 * again just before sending.
 */
const READS_AFTER_END_MS = 60 * 60 * 1000;
async function notEnded(row, action) {
  const { rows: [e] } = await ledger.query('SELECT ended_at FROM signer.aster_key_ends WHERE key_id = $1', [row.key_id]);
  if (!e) return;
  if (!READS.has(action)) no('This grant has ended: its key only reads now, to learn how its last orders ended.', 'key_ended', 409);
  if (Date.now() > new Date(e.ended_at).getTime() + READS_AFTER_END_MS) no('This grant ended over an hour ago: its key reads nothing more.', 'key_ended', 409);
}

/** The trade service's word that a grant ended: from now its key only reads, for an hour at most. Idempotent. */
async function endKey(req) {
  const keyId = String(req?.key_id || ''); const accountId = String(req?.account_id ?? '');
  if (!/^aster-agent-[0-9a-f]{32}$/.test(keyId) || !/^\d+$/.test(accountId)) no('endKey names an Aster key and its account.', 'bad_request', 400);
  const { rows: [k] } = await ledger.query('SELECT account_id, venue FROM signer.agent_keys WHERE key_id = $1', [keyId]);
  if (!k || k.venue !== 'aster') no('The signing service holds no Aster key by that id.', 'unknown_key', 404);
  if (String(k.account_id) !== accountId) no('That key id belongs to another account.', 'wrong_agent', 409);
  const { rows: [e] } = await ledger.query(
    'INSERT INTO signer.aster_key_ends (key_id) VALUES ($1) ON CONFLICT (key_id) DO UPDATE SET key_id = EXCLUDED.key_id RETURNING ended_at', [keyId]);
  return { key_id: keyId, ended_at: new Date(e.ended_at).toISOString(), reads_until: new Date(new Date(e.ended_at).getTime() + READS_AFTER_END_MS).toISOString() };
}

/** One read with the key, signed and sent here (for this service's own checks). */
async function read(row, account, agent, action, params, purpose) {
  const request = await ledger.tx(c => signed(c, { row, account, agent, action, params, purpose: `signer:${purpose}` }));
  relay.check(action, request, { wallet: account, markets: new Set(), auto: true });
  return sendOn(row, { action, signed: request });
}

/**
 * Aster shows the account approving this key, as the grant approved it: perps only, never spot or withdrawals, locked to
 * RektBull's outbound address, ending no later than the terms (an hour's leeway). Read with the key itself, for the
 * account its terms name: Aster answers it only for an account that approved it.
 */
async function approvedHere(row, account, agent, terms, checks, { protect = false } = {}) {
  let list;
  try {
    list = await read(row, account, agent, 'agents', {}, 'approval');
  } catch (err) {
    if (err instanceof SignRefused && err.code === 'aster_refused') no(`Aster doesn't accept this key for the account (${err.message}), so nothing was signed.`, 'agent_not_approved', 409, checks);
    throw err;
  }
  const mine = (Array.isArray(list) ? list : list ? [list] : []).find(x => String(x.agentAddress || '').toLowerCase() === agent);
  const fail = why => no(`Not signed: ${why}.`, 'agent_not_approved', 409, [...checks, { check: 'approval', ok: false, source: 'Aster (GET /fapi/v3/agent)', why }]);
  if (!mine) fail('Aster doesn\'t list this key among the account\'s agents');
  // The fields Aster's list carries, as the approval sent them; each one present is held to what RektBull approves.
  const yes = v => v === true || v === 'true';
  if (mine.canWithdraw !== undefined && yes(mine.canWithdraw)) fail('Aster shows the key may withdraw');
  if (mine.canSpotTrade !== undefined && yes(mine.canSpotTrade)) fail('Aster shows the key may trade spot');
  if (mine.canPerpTrade !== undefined && !yes(mine.canPerpTrade)) fail('Aster shows the key can\'t trade perps');
  if (mine.ipWhitelist !== undefined && String(mine.ipWhitelist) !== env.asterAgentIpWhitelist) fail(`Aster shows the key locked to ${mine.ipWhitelist || 'no address'}, not RektBull's (${env.asterAgentIpWhitelist})`);
  const exp = Number(mine.expired);
  if (mine.expired !== undefined && !(exp > Date.now())) fail('Aster shows the key\'s approval has ended');
  // Only an open needs the approval to end with the terms: a close or a cancel is never blocked by it (stopping is
  // never blocked, #247 review).
  if (!protect && mine.expired !== undefined && exp > terms.validUntil + 3600000) fail('Aster lets the key trade for longer than the user\'s terms');
  checks.push({ check: 'approval', ok: true, source: 'Aster (GET /fapi/v3/agent)', name: mine.agentName ?? null, expires: mine.expired ?? null, ip_whitelist: mine.ipWhitelist ?? null });
}

/** The market now, on this service's own read: listed, with a mark and an index that agree. */
async function marketNow(symbol, checks) {
  const m = (await markets.list({ fresh: true })).markets.find(x => x.symbol === symbol);
  if (!m) no(`${symbol} isn't an Aster perp trading now.`, 'unknown_market', 422, checks);
  if (!(m.mark > 0) || !(m.index > 0)) no(`Aster shows no mark or index price for ${symbol} right now.`, 'no_price', 503, checks);
  const gap = Math.abs(m.mark - m.index) / m.index;
  checks.push({ check: 'price', ok: gap <= band(), source: `${aster.SOURCE} (premiumIndex)`, mark: m.mark, index: m.index, band_bps: env.asterAutoPriceBandBps });
  if (gap > band()) no(`${symbol}'s mark (${m.mark}) and index (${m.index}) are more than ${band() * 100}% apart.`, 'prices_apart', 422, checks);
  return m;
}

/** A limit order's price within the band of the mark, on the side that costs the user: a buy at most above, a sale below. */
function checkBand(m, price, buy, checks) {
  // One part in a billion of slack: the band's edge in floating point (65000 × 1.005 is 65324.99999999999) is a price
  // the trade service rounds to exactly (65325), and that is within the band.
  const slack = m.mark * 1e-9;
  const ok = buy ? price <= m.mark * (1 + band()) + slack : price >= m.mark * (1 - band()) - slack;
  if (!(price > 0) || !ok) no(`The order's price (${price}) is over ${band() * 100}% from ${m.symbol}'s mark (${m.mark}).`, 'outside_band', 422, checks);
}

/**
 * A stop-loss or take-profit against the mark: one that closes a long is a sale, and its stop is under the mark (a
 * stop-loss) or over it (a take-profit); one that closes a short is a buy, the other way round. So it waits for the
 * price to move and never fires at once (second audit, SG2-1).
 */
function checkTrigger(m, params, checks) {
  const stop = Number(params.stopPrice);
  const closesLong = params.side === 'SELL';
  const below = (params.type === 'STOP_MARKET') === closesLong;
  const ok = stop > 0 && (below ? stop < m.mark : stop > m.mark);
  checks.push({ check: 'trigger', ok, source: `${aster.SOURCE} (premiumIndex)`, mark: m.mark, stop_price: stop });
  const kind = params.type === 'STOP_MARKET' ? 'stop-loss' : 'take-profit';
  if (!ok) no(`This ${kind} (trigger ${stop}) would fire at once or on the wrong side of ${m.symbol}'s mark (${m.mark}): automatic triggers wait for the price to move.`, 'trigger_fires_now', 422, checks);
}

/** The account's margin settings for symbol, as Aster shows them, and its position: { isolated, leverage, amt } or null. */
async function settingsOf(row, account, agent, symbol) {
  const list = await read(row, account, agent, 'positions', { symbol }, 'margin');
  const p = (Array.isArray(list) ? list : []).find(x => x.symbol === symbol);
  return p ? { isolated: String(p.marginType || '').toLowerCase() === 'isolated', leverage: Number(p.leverage), amt: Number(p.positionAmt) || 0 } : null;
}

/** The terms stored for this key, checked again as signed; and whether they're in force and the ones the caller holds. */
async function termsFor(account, agent, now) {
  const stored = await ledger.query('SELECT * FROM signer.aster_terms WHERE agent = $1', [agent]).then(r => r.rows[0]);
  if (!stored) no('No terms signed by the account are stored for this key.', 'no_terms', 409);
  if (stored.account !== account) no('The terms stored for this key are another account\'s.', 'wrong_account', 409);
  const v = asterTerms.verify({ terms: stored.terms, chain_id: Number(stored.chain_id), signature: stored.signature }, { account, agent, now: Math.min(now, Number(stored.terms.validUntil)) });
  return v;
}

const TERMS_NOT_CURRENT = 'The terms the trade service holds for this grant aren\'t the ones the user last sent here: nothing new is opened until they agree (the user signs them again on the Aster page).';

/**
 * Checks a request, signs it with the grant's key and sends it to Aster. req: { action, params (Aster's, without user,
 * signer and nonce), account (the user's wallet), agent (the key's address), key_id, terms_issued_at, purpose }.
 * Returns { answer: Aster's, checks }.
 */
/**
 * A close or a cancel, from what's sent (never a caller's flag): protective, so a provider's daily limit never refuses
 * it or the reads it needs here, as in the trade service (providers/usage.js). A read is protective when the trade
 * service made it for a close (`protective`; a read moves nothing). #247 review.
 */
function isProtect(req) {
  const p = req?.params && typeof req.params === 'object' ? req.params : {};
  const action = String(req?.action || '');
  if (action === 'cancel') return true;
  if (action === 'order') return String(p.reduceOnly) === 'true'; // closePosition is never signed (SG2-2)
  return READS.has(action) && req?.protective === true;
}

function send(req, opts) {
  return isProtect(req) ? usage.protective(() => sendNow(req, opts, true)) : sendNow(req, opts, false);
}

async function sendNow(req, { now = Date.now() } = {}, protect = false) {
  await sweepHeld();
  const sendBy = Math.min(Number(req?.send_by) > 0 ? Number(req.send_by) : Infinity, Date.now() + SEND_WITHIN_MS);
  if (Date.now() > sendBy) no('Not signed: the trade service\'s time for it has run out, so nothing goes to Aster.', 'too_late', 409);
  if (!env.asterAutoEnabled) no('Automatic trading on Aster isn\'t switched on (ASTER_AUTO_ENABLED).', 'not_enabled', 503);
  if (!env.asterAgentIpWhitelist) no('RektBull\'s outbound address isn\'t set (ASTER_AGENT_IP_WHITELIST), so nothing is signed for Aster.', 'not_enabled', 503);
  const account = lowerAddr(req?.account, 'account');
  const agent = lowerAddr(req?.agent, 'agent');
  if (account === agent) no('A key can\'t be its own account.', 'bad_request', 400);
  const action = String(req.action || '');
  if (!READS.has(action) && !WRITES.has(action)) no(`Automatic Aster trading signs orders, cancels, margin settings and reads of the account only, never "${action}".`, 'action_not_signed');
  const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? { ...req.params } : no('params must be the request\'s parameters.', 'bad_request', 400);
  for (const k of ['user', 'signer', 'nonce', 'asterChain', 'signature']) if (k in params) no(`params can't carry ${k}: this service sets it.`, 'bad_request', 400);
  for (const k of Object.keys(params)) if (!relay.ACTIONS[action].keys.includes(k)) no(`${action} can't carry ${k}.`, 'bad_request', 400);
  for (const [k, val] of Object.entries(params)) {
    // A plain value of the characters Aster takes as they are, refused here as a bad request, never failing later.
    if (!['string', 'number', 'boolean'].includes(typeof val) || !/^[A-Za-z0-9._,/-]{0,100}$/.test(String(val))) no(`${k} must be a plain value.`, 'bad_request', 400);
    params[k] = String(val);
  }
  // The trade service's client id, kept for this service's records and its answer; Aster is sent the wire id.
  const told = action === 'order' ? params.newClientOrderId : params.origClientOrderId;
  const wire = told ? wireId(account, told) : null;
  const purpose = String(req.purpose || action).slice(0, 80);

  // The key: one this service made for Aster, still held, with terms signed by the account's own wallet naming it.
  const row = await keystore.live(req.key_id, agent, 'aster').catch(err => no(err.message, err.code || 'agent_key', err.status || 503));
  await notEnded(row, action);
  const v = await termsFor(account, agent, now);
  const inForce = v.terms.validUntil > now;
  const checks = [];

  if (READS.has(action)) {
    const sent = wire ? { ...params, origClientOrderId: wire } : params;
    const request = await ledger.tx(c => signed(c, { row, account, agent, action, params: sent, purpose, checks }));
    relay.check(action, request, { wallet: account, markets: new Set(), auto: true });
    const answer = await sendOn(row, { action, signed: request, sendBy }).catch(async err => {
      // Only the open's own read-back tells (its market, by its client id alone): a query naming an order id too, or
      // another market, may be refused for something else (#247 review).
      if (action === 'queryOrder' && wire && !params.orderId && err instanceof SignRefused && err.aster?.code === -2013) await neverPlaced(account, told, params.symbol);
      throw err;
    });
    // Only Aster's answer for that very order settles it (a query naming two ids may be answered for the other one).
    if (action === 'queryOrder' && wire && answer?.clientOrderId === wire) await settle(account, told, answer);
    return { answer: asTold(answer, wire, told), checks };
  }

  const symbol = String(params.symbol || '');
  if (!SYMBOL.test(symbol)) no('symbol must be an Aster market, such as BTCUSDT.', 'bad_request', 400);
  await approvedHere(row, account, agent, v.terms, checks, { protect });
  const cap = Math.min(v.terms.maxLeverage, env.asterAutoMaxLeverage);
  const needsTerms = () => {
    if (!inForce) no('The terms this user signed for automatic Aster trading have ended. Nothing new is opened until they sign again.', 'terms_ended', 409, checks);
    if (Number(req.terms_issued_at) !== v.terms.issuedAt) no(TERMS_NOT_CURRENT, 'terms_not_current', 409, checks);
    if (v.markets && !v.markets.includes(symbol)) no(`The user's terms don't cover ${symbol}.`, 'market_not_allowed', 422, checks);
  };
  let open = null; let listed = new Set([symbol]);

  if (action === 'marginType') {
    if (params.marginType !== 'ISOLATED') no('Automatic trading uses isolated margin only.', 'cross_margin', 422, checks);
    needsTerms();
  } else if (action === 'leverage') {
    needsTerms();
    if (!(/^\d+$/.test(params.leverage) && Number(params.leverage) >= 1 && Number(params.leverage) <= cap)) no(`Leverage must be a whole number from 1 to ${cap} (the user's cap and this service's).`, 'over_leverage', 422, checks);
  } else if (action === 'cancel') {
    // Only an order this service placed for the account: never the user's own (their stop-losses above all).
    // Each id the cancel names must be that same order's (Aster may act on either one when both are sent).
    const byId = String(params.orderId || ''); const byClient = String(params.origClientOrderId || '');
    if (!byId && !byClient) no('A cancel names the order (orderId or origClientOrderId).', 'bad_request', 400, checks);
    const { rows: [o] } = await ledger.query(
      `SELECT * FROM signer.aster_orders WHERE account = $1 AND symbol = $2 AND ($3 = '' OR order_id = $3) AND ($4 = '' OR client_id = $4)`,
      [account, symbol, byId, byClient]);
    if (!o) no('The account has no automatic order by that id in that market.', 'no_order', 409, checks);
    // Cancelled by Aster's own id for it, so Aster acts on that order alone: one whose answer was lost is first read
    // from Aster and must be the one signed here (a client id alone is never proof: the user's own order may carry it).
    params.orderId = o.order_id || await placedHere(row, account, agent, o, checks);
  } else {
    // Only reduce-only makes a close: Aster's closePosition is never signed (it's a flag of stop orders alone, and a close
    // the signing service can't size; the trade service never sends it). Second audit, SG2-2.
    if ('closePosition' in params) no('Automatic orders never carry closePosition: a close is reduce-only, with its quantity.', 'bad_request', 400, checks);
    const closes = params.reduceOnly === 'true';
    const buy = params.side === 'BUY';
    if (!['BUY', 'SELL'].includes(params.side)) no('side is BUY or SELL.', 'bad_request', 400, checks);
    if (params.type === 'MARKET') no('Automatic trading sends limit orders only.', 'market_order', 422, checks);
    // Every order names its client order id, recorded here before it's sent: so an order Aster took is this service's to
    // cancel, and the trade service's to find, even if what happens after Aster's answer is lost.
    if (!/^[A-Za-z0-9._-]{1,36}$/.test(params.newClientOrderId || '')) no('An automatic order names its client order id.', 'bad_request', 400, checks);
    if (!closes) {
      // An open: everything the terms and the rules ask, on this service's own reads.
      needsTerms();
      if (params.type !== 'LIMIT' || params.timeInForce !== 'IOC') no('An automatic open is a limit order, immediate-or-cancel.', 'not_ioc', 422, checks);
      const m = await marketNow(symbol, checks);
      const thin = !(m.volume_usd >= env.asterAutoMinDayVolumeUsd);
      checks.push({ check: 'volume', ok: !thin || v.thin, source: `${aster.SOURCE} (24-hour tickers)`, volume_usd: m.volume_usd, min_usd: env.asterAutoMinDayVolumeUsd });
      if (thin && !v.thin) no(`Not opened in ${symbol}: it trades under $${env.asterAutoMinDayVolumeUsd.toLocaleString('en-US')} in 24 hours, and the user didn't choose thin markets.`, 'needs_opt_in', 422, checks);
      const price = Number(params.price);
      checkBand(m, price, buy, checks);
      // What it can cost: a buy fills at its limit or lower. A sale fills at its limit or higher, so a short counts at
      // the most the band lets the mark be (its limit over 1 - band) and the band above that (#247 review).
      const notional = Number(params.quantity) * (buy ? price : shortBasis(price));
      if (!(notional > 0)) no('An open needs a quantity.', 'bad_request', 400, checks);
      if (notional > v.terms.maxTradeUsd * FLOAT_EDGE) no(`$${Math.round(notional)} is over the user's per-trade amount of $${v.terms.maxTradeUsd}.`, 'over_trade_limit', 422, checks);
      // Isolated margin and the leverage cap, as Aster shows them; for a market the account holds nothing in, Aster may
      // show nothing: then only as this service set them itself, just before.
      const s = await settingsOf(row, account, agent, symbol);
      if (s) {
        if (!s.isolated) no(`The account's ${symbol} margin is cross, not isolated.`, 'cross_margin', 422, checks);
        if (!(s.leverage >= 1 && s.leverage <= cap)) no(`The account's ${symbol} leverage is ${s.leverage}x, over ${cap}x.`, 'over_leverage', 422, checks);
        if (s.amt !== 0 && (s.amt > 0) !== buy) no(`The account holds a ${s.amt > 0 ? 'long' : 'short'} in ${symbol}: an automatic open never closes or flips it.`, 'would_flip', 422, checks);
        checks.push({ check: 'margin', ok: true, source: 'Aster (positionRisk)', isolated: true, leverage: s.leverage, cap });
      } else {
        const { rows: [set] } = await ledger.query(
          `SELECT * FROM signer.aster_settings WHERE account = $1 AND symbol = $2 AND isolated_at > now() - make_interval(secs => $3) AND leverage_at > now() - make_interval(secs => $3)`,
          [account, symbol, SETTINGS_MS / 1000]);
        if (!set || !(set.leverage >= 1 && set.leverage <= cap)) no(`Aster shows no ${symbol} margin settings for the account, and this service didn't just set them: set isolated margin and the leverage first.`, 'margin_unknown', 409, checks);
        checks.push({ check: 'margin', ok: true, source: 'this service\'s own settings (Aster accepted them)', isolated: true, leverage: set.leverage, cap });
      }
      open = { clientId: params.newClientOrderId, notional };
    } else {
      // A close: reduce-only (second audit, SG2-1). A limit close is immediate-or-cancel within the band: it never rests
      // on the book or gives the position away. A stop-loss or take-profit fills at market once triggered (which Aster
      // does): triggered by the mark price (Aster's mark follows the index, so a few trades in a thin market can't fire
      // it), on the side of the mark its kind is for, so it never fires at once.
      if (params.type === 'LIMIT') {
        if (params.timeInForce !== 'IOC') no('An automatic limit close is immediate-or-cancel: it never rests on the book.', 'not_ioc', 422, checks);
        checkBand(await marketNow(symbol, checks), Number(params.price), buy, checks);
      } else if (['STOP_MARKET', 'TAKE_PROFIT_MARKET'].includes(params.type)) {
        if (params.workingType !== 'MARK_PRICE') no('An automatic stop-loss or take-profit is triggered by the mark price (workingType MARK_PRICE).', 'bad_trigger', 422, checks);
        checkTrigger(await marketNow(symbol, checks), params, checks);
      } else no('A close is a limit order, a stop-loss or a take-profit.', 'bad_request', 400, checks);
    }
    listed = new Set((await markets.list()).markets.map(x => x.symbol));
  }

  if (req.hold === true && !open) no('Only an open is held to be sent later.', 'bad_request', 400, checks);
  // The relay's rules on the request as it will be signed (a stand-in signature): nothing that moves money, RektBull's
  // fees only. Refused here, nothing is logged or signed.
  // From here on, what's signed and sent names the wire id; this service's records keep the trade service's (told).
  if (wire) params[action === 'order' ? 'newClientOrderId' : 'origClientOrderId'] = wire;
  const { msg: preview } = A.agentRequest(params, { user: account, signer: agent, network: aster.network() });
  try {
    relay.check(action, `${preview}&signature=${STAND_IN_SIG}`, { wallet: account, markets: listed, auto: true });
  } catch (err) {
    if (err instanceof relay.RelayRefused) no(err.message, err.code, err.status, checks);
    throw err;
  }

  // An order's record, before it's signed: each client id once per market, so the record is this order's alone. One
  // that isn't signed, isn't sent or Aster refuses is removed (below): only an order Aster may hold is cancelled by it.
  const forget = () => ledger.query('DELETE FROM signer.aster_orders WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL', [account, symbol, told]);
  if (action === 'order') {
    const placed = { side: params.side, type: params.type, quantity: params.quantity, price: params.price, stopPrice: params.stopPrice };
    await ledger.query('INSERT INTO signer.aster_orders (account, symbol, client_id, agent, request) VALUES ($1, $2, $3, $4, $5)',
      [account, symbol, told, agent, JSON.stringify(placed)]).catch(err => {
      if (err.code === '23505') no('An order with that client order id was signed already for this market: each is used once.', 'already_signed', 409, checks);
      throw err;
    });
  }

  const heldToken = req.hold === true ? crypto.randomBytes(24).toString('hex') : null;
  let request;
  try {
    if (open) {
      request = await ledger.withAccount(`aster:${account}`, async c => {
        const { rows: [t] } = await c.query('SELECT issued_at FROM signer.aster_terms WHERE agent = $1 FOR UPDATE', [agent]);
        if (!t || Number(t.issued_at) !== v.terms.issuedAt) no(`${TERMS_NOT_CURRENT} Newer terms arrived while this was checked.`, 'terms_not_current', 409, checks);
        const { rows: [u] } = await c.query(
          `SELECT COALESCE(SUM(COALESCE(filled_usd, notional_usd)), 0) AS used FROM signer.aster_opens WHERE account = $1 AND signed_at > now() - interval '24 hours'`, [account]);
        const used = Number(u.used);
        checks.push({ check: '24h', ok: used + open.notional <= v.terms.maxDayUsd * FLOAT_EDGE, source: 'this service\'s own record of what it signed', used_usd: used, max_usd: v.terms.maxDayUsd });
        if (used + open.notional > v.terms.maxDayUsd * FLOAT_EDGE) no(`It would make $${Math.round(used + open.notional)} in 24 hours, over the user's $${v.terms.maxDayUsd} a day.`, 'over_day_limit', 422, checks);
        const { rowCount } = await c.query(
          'INSERT INTO signer.aster_opens (client_id, account, agent, symbol, notional_usd) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (client_id) DO NOTHING',
          [open.clientId, account, agent, symbol, open.notional]); // exact, as checked: never rounded (#247 review)
        if (!rowCount) no('An open with that client order id was signed already: it is never signed twice.', 'already_signed', 409, checks);
        const r = await signed(c, { row, account, agent, action, params, purpose, checks });
        // Held: its record commits with the reservation, or neither does (#247 review).
        if (heldToken) {
          await c.query(
            `INSERT INTO signer.aster_held (token, key_id, account, symbol, client_id, request, notional_usd, open_until, send_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [heldToken, row.key_id, account, symbol, told, r, open.notional, v.terms.validUntil, sendBy]);
        }
        return r;
      });
    } else {
      request = await ledger.tx(c => signed(c, { row, account, agent, action, params, purpose, checks }));
    }
  } catch (err) {
    if (action === 'order') await forget();
    throw err;
  }

  // Held (#247 review): signed and recorded, sent only once the trade service has checked its own hold again (sendHeld).
  if (heldToken) return { held: heldToken, send_by: new Date(sendBy).toISOString(), checks };
  const answer = await finish(row, { action, request, sendBy, openUntil: open ? v.terms.validUntil : Infinity, account, symbol, told, open, params });
  return { answer: asTold(answer, wire, told), checks };
}

/**
 * Sends what was signed, once, and records what Aster said: the order's id, an open's fill against the 24 hours, the
 * margin settings it set. One that placed nothing for certain is taken off both records.
 */
async function finish(row, { action, request, sendBy, openUntil, account, symbol, told, open, params = {} }) {
  const forget = () => ledger.query('DELETE FROM signer.aster_orders WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL', [account, symbol, told]);
  const answer = await sendOn(row, { action, signed: request, sendBy, openUntil }).catch(async err => {
    // Aster's -4046 ("no need to change margin type"): already isolated, which is what was asked.
    if (action === 'marginType' && err.aster?.code === -4046) { await settingsSet(account, symbol, { isolated: true }); }
    // An open refused for certain (by Aster, or not sent at all) took nothing: it stops counting against the 24 hours.
    // No answer at all is left counted until it's read back (settle).
    const placedNothing = err instanceof SignRefused && ['aster_refused', 'too_late', 'terms_ended', 'key_ended', 'agent_key_disabled'].includes(err.code);
    if (open && placedNothing) {
      await ledger.query('UPDATE signer.aster_opens SET filled_usd = 0, settled_at = now() WHERE client_id = $1 AND account = $2 AND settled_at IS NULL', [open.clientId, account]);
    }
    // Nor is an order placed for certain this service's to cancel: Aster may have refused it for a client id the user's
    // own order already holds (#247 review).
    if (action === 'order' && placedNothing) await forget();
    throw err;
  });
  if (action === 'order' && answer && answer.orderId !== undefined) {
    await ledger.query('UPDATE signer.aster_orders SET order_id = $4 WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL',
      [account, symbol, told, String(answer.orderId)]);
  }
  if (open) await settle(account, open.clientId, answer);
  if (action === 'marginType') await settingsSet(account, symbol, { isolated: true });
  if (action === 'leverage') await settingsSet(account, symbol, { leverage: Number(params.leverage) });
  return answer;
}

/**
 * A held open never sent: it placed nothing, so it's off the 24 hours and the order record. In the same transaction as
 * the held record's deletion (`c`), so a cleanup that fails leaves it held, for the next sweep (#247 review).
 */
async function unsend(c, h) {
  await c.query('UPDATE signer.aster_opens SET filled_usd = 0, settled_at = now() WHERE client_id = $1 AND account = $2 AND settled_at IS NULL', [h.client_id, h.account]);
  await c.query('DELETE FROM signer.aster_orders WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL', [h.account, h.symbol, h.client_id]);
}
/** Held opens whose time ran out: dropped, never sent. One that fails stays held for the next sweep, and blocks nothing. */
async function sweepHeld() {
  await ledger.tx(async c => {
    const { rows } = await c.query('DELETE FROM signer.aster_held WHERE send_by < $1 RETURNING *', [Date.now()]);
    for (const h of rows) await unsend(c, h);
  }).catch(err => logger.error('signer: held Aster opens not dropped yet: the next request tries again', { error: err.message }));
}

/**
 * The second step of a held open: { held, go }. With go, it's sent now (every check at sending applies again: the key,
 * the grant's end, send_by, the terms' end); without, it's dropped. Taken once: a second call finds nothing.
 */
async function sendHeld(req) {
  await sweepHeld();
  const token = String(req?.held || '');
  if (!/^[0-9a-f]{48}$/.test(token)) no('Name the held open.', 'bad_request', 400);
  if (req.go !== true) {
    const dropped = await ledger.tx(async c => {
      const { rows: [h] } = await c.query('DELETE FROM signer.aster_held WHERE token = $1 RETURNING *', [token]);
      if (h) await unsend(c, h);
      return h;
    });
    if (!dropped) no('No open is held by that name: it was sent or dropped already, or its time ran out. Nothing is sent.', 'not_held', 409);
    return { sent: false };
  }
  // Taken to be sent: from here it may reach Aster, so it counts in full until Aster's answer, or a read-back, says.
  const { rows: [h] } = await ledger.query('DELETE FROM signer.aster_held WHERE token = $1 RETURNING *', [token]);
  if (!h) no('No open is held by that name: it was sent or dropped already, or its time ran out. Nothing is sent.', 'not_held', 409);
  const told = h.client_id;
  const answer = await finish({ key_id: h.key_id }, {
    action: 'order', request: h.request, sendBy: Number(h.send_by), openUntil: Number(h.open_until), account: h.account, symbol: h.symbol, told,
    open: { clientId: told, notional: Number(h.notional_usd) },
  });
  return { answer: asTold(answer, wireId(h.account, told), told), checks: [] };
}

/**
 * Aster's id for an automatic order whose answer was lost (none recorded), once Aster shows the wire id this service
 * sent it under (wireId: no other order holds one) on an order that is the one signed here: the same market, side, type,
 * size and prices.
 */
async function placedHere(row, account, agent, o, checks) {
  let a;
  try {
    a = await read(row, account, agent, 'queryOrder', { symbol: o.symbol, origClientOrderId: wireId(account, o.client_id) }, 'cancel-check');
  } catch (err) {
    // Only Aster's "Order does not exist" says it's gone; any other refusal says nothing either way (#264 review).
    if (err instanceof SignRefused && err.code === 'aster_refused' && err.aster?.code === -2013) no(`Aster shows no order by that client id: nothing to cancel (${err.message}).`, 'no_order', 409, checks);
    if (err instanceof SignRefused && err.code === 'aster_refused') no(`Aster's answer doesn't say whether that order is there (${err.message}), so it isn't cancelled yet.`, 'not_verified', 409, checks);
    throw err;
  }
  const r = o.request || {};
  const num = (x, y) => (y === undefined || y === null || y === '' ? true : Number(x) === Number(y));
  const same = Boolean(a) && a.clientOrderId === wireId(account, o.client_id) && a.symbol === o.symbol && a.side === r.side && (a.origType || a.type) === r.type
    && num(a.origQty, r.quantity) && num(a.price, r.price) && num(a.stopPrice, r.stopPrice) && a.orderId !== undefined && a.orderId !== null;
  checks.push({ check: 'own_order', ok: same, source: 'Aster (queryOrder), against what this service signed' });
  if (!same) no('Aster\'s order by that client id isn\'t the one this service signed, so it isn\'t cancelled: it may be the user\'s own.', 'not_ours', 409, checks);
  await ledger.query('UPDATE signer.aster_orders SET order_id = $4 WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL',
    [o.account, o.symbol, o.client_id, String(a.orderId)]);
  return String(a.orderId);
}

async function settingsSet(account, symbol, { isolated = false, leverage = null }) {
  await ledger.query(
    `INSERT INTO signer.aster_settings (account, symbol, isolated_at, leverage, leverage_at) VALUES ($1, $2, CASE WHEN $3 THEN now() END, $4, CASE WHEN $4::int IS NOT NULL THEN now() END)
     ON CONFLICT (account, symbol) DO UPDATE SET isolated_at = COALESCE(CASE WHEN $3 THEN now() END, signer.aster_settings.isolated_at),
       leverage = COALESCE($4, signer.aster_settings.leverage), leverage_at = COALESCE(CASE WHEN $4::int IS NOT NULL THEN now() END, signer.aster_settings.leverage_at)`,
    [account, symbol, isolated, leverage]);
}

/**
 * Aster has no order by an open's wire id (-2013, read back in its own market by its client id alone) NEVER_PLACED_MS after it was signed:
 * it was never placed, so it stops counting against the 24 hours and leaves the order record (#247 review). Aster takes
 * a signed request only within 60 seconds of its nonce, which is set when it's signed (with signed_at), so none can
 * still arrive by then; and an order Aster no longer shows that way filled nothing. Sooner, it's still counted.
 */
const NEVER_PLACED_MS = 15 * 60 * 1000; // as the trade service's own (src/aster/auto.js)
async function neverPlaced(account, clientId, symbol) {
  await ledger.tx(async c => {
    const { rows: [o] } = await c.query(
      `UPDATE signer.aster_opens SET filled_usd = 0, settled_at = now()
        WHERE client_id = $1 AND account = $2 AND symbol = $4 AND settled_at IS NULL AND signed_at < now() - make_interval(secs => $3)
          AND NOT EXISTS (SELECT 1 FROM signer.aster_held h WHERE h.client_id = $1 AND h.account = $2)
        RETURNING symbol`, [clientId, account, NEVER_PLACED_MS / 1000, symbol]);
    if (o) await c.query('DELETE FROM signer.aster_orders WHERE account = $1 AND symbol = $2 AND client_id = $3 AND order_id IS NULL', [account, o.symbol, clientId]);
  });
}

/** An open's final state, from Aster's answer or a later read of it: what filled replaces its full notional. */
async function settle(account, clientId, o) {
  if (!SETTLED.has(o?.status)) return;
  const usd = Number(o.executedQty || 0) * Number(o.avgPrice || 0); // exact, as the 24 hours are checked
  if (!Number.isFinite(usd)) return;
  await ledger.query('UPDATE signer.aster_opens SET filled_usd = $3, settled_at = now() WHERE client_id = $1 AND account = $2 AND settled_at IS NULL', [clientId, account, usd]);
}

/** Stores terms the user signed: refused unless signed by the account's own wallet, just now, naming a key this service holds for Aster. */
async function receiveTerms(body, { now = Date.now() } = {}) {
  const account = String(body?.terms?.account || '').toLowerCase();
  if (!ADDR.test(account)) no('The terms name no account.', 'bad_request', 400);
  const v = asterTerms.verify(body, { account, now, fresh: true });
  const agent = v.terms.agent.toLowerCase();
  const { rows: [key] } = await ledger.query(`SELECT 1 FROM signer.agent_keys WHERE venue = 'aster' AND address = $1 AND shredded_at IS NULL`, [agent]);
  if (!key) no('These terms name a key the signing service doesn\'t hold for Aster.', 'unknown_key', 422);
  const { rows } = await ledger.query(
    `INSERT INTO signer.aster_terms (agent, account, terms, chain_id, signature, issued_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (agent) DO UPDATE SET terms = EXCLUDED.terms, chain_id = EXCLUDED.chain_id, signature = EXCLUDED.signature,
       issued_at = EXCLUDED.issued_at, received_at = now()
     WHERE signer.aster_terms.issued_at < EXCLUDED.issued_at AND signer.aster_terms.account = EXCLUDED.account
     RETURNING *`,
    [agent, account, JSON.stringify(v.terms), v.chainId, v.signature, v.terms.issuedAt]);
  if (!rows.length) {
    const { rows: [cur] } = await ledger.query('SELECT issued_at, account FROM signer.aster_terms WHERE agent = $1', [agent]);
    if (!(cur && cur.account === account && Number(cur.issued_at) === v.terms.issuedAt)) no('Newer terms are already in place for this key, or it is another account\'s.', 'older_terms', 409);
  }
  logger.info('signer: aster terms stored', { agent, account, issued_at: v.terms.issuedAt });
  return { stored: true, terms: asterTerms.present(v.terms) };
}

module.exports = { send, sendHeld, receiveTerms, endKey, SignRefused, wireId, READS_AFTER_END_MS };
