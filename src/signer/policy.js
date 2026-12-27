/**
 * The signing service's rules for Hyperliquid automatic trading (docs/HYPERLIQUID.md, "The signing service").
 *
 * The trade service decides what to trade; this service decides whether it may be signed, on its own reads: the
 * terms the user signed (signer/terms.js, stored in its own records, signer/ledger.js), Hyperliquid's own word that the
 * agent trades for that account, the market as Hyperliquid shows it now, the market rules (hyperliquid/rules.js) and
 * what it has itself signed in the last 24 hours. It never takes the trade service's word for any of them. It is the
 * only service allowed to sign with a Hyperliquid agent key: one it keeps sealed under its KMS wrap key
 * (signer/keystore.js), or an HSM key in KMS (hyperliquid/agentKeys.js, for keys made while HL_AGENT_KEY_STORAGE=hsm).
 *
 * What it signs, and nothing else:
 *   - an open: one immediate-or-cancel order, priced within the band of the mark, under the user's terms (market, per
 *     trade, 24 hours, leverage, opt-ins) and the market rules (in an automatic market), at most the book's share;
 *   - a close: reduce-only, immediate-or-cancel within the band (needs no terms: stopping is never blocked);
 *   - a stop-loss or take-profit: reduce-only market triggers that don't fire at once, within Hyperliquid's own 10% of
 *     their trigger;
 *   - a leverage change: isolated, at most the terms' cap (and HL_AUTO_MAX_LEVERAGE's and the market's);
 *   - a cancel, only of an order this service signed for that account in that market (signer.hl_orders), never one the
 *     user placed themselves.
 * Every order carries a client id, recorded as it's signed. An HSM key version recorded as ended never signs again.
 * Each also passes the relay's rules (relay.check, { auto: true }): RektBull's fees only, nothing that moves money.
 * Each signature lives at most a minute (expiresAfter).
 */
const env = require('../config/env');
const logger = require('../config/logger');
const hl = require('../providers/hyperliquid');
const H = require('../../public/hl-core.js');
const markets = require('../hyperliquid/markets');
const relay = require('../hyperliquid/relay');
const rules = require('../hyperliquid/rules');
const agentKeys = require('../hyperliquid/agentKeys');
const keystore = require('./keystore');
const terms = require('./terms');
const ledger = require('./ledger');

const SIGNATURE_LIFE_MS = 60 * 1000;
const PRICE_SLACK = 0.001; // the trade service read the mark a moment before this did
const SIZE_SLACK = 1.01; // sizes are rounded to the market's decimals
const TRIGGER_SLIPPAGE = 0.1; // Hyperliquid's own on market take-profit and stop-loss orders
const ROLE_TTL_MS = 10 * 60 * 1000;
const ADDR = /^0x[0-9a-f]{40}$/;

class SignRefused extends Error {
  constructor(message, status = 422, code = 'signer_refused', checks = []) { super(message); this.status = status; this.code = code; this.checks = checks; }
}
const no = (m, code = 'signer_refused', status = 422, checks = []) => { throw new SignRefused(m, status, code, checks); };

/* ── the agent, by Hyperliquid's own word ── */

const roles = new Map(); // agent -> { user, at }: only a matching answer is reused, for 10 minutes, in this process
/** Does Hyperliquid show this account approving this agent, unexpired, and the agent trading for this account? */
async function agentTradesFor(account, agent) {
  const ap = await markets.approvals(account, { ms: 0 });
  if (ap.agents_error) no(`Hyperliquid's approved agents couldn't be read (${ap.agents_error}), so nothing was signed.`, 'hyperliquid_unreadable', 503);
  const a = (ap.agents || []).find(x => x.address === agent);
  if (!a) no('Hyperliquid doesn\'t show this account approving this agent.', 'agent_not_approved', 409);
  if (a.valid_until && Number(a.valid_until) < Date.now() + 30000) no('This agent\'s approval on Hyperliquid has expired.', 'agent_not_approved', 409);
  const hit = roles.get(agent);
  if (!(hit && hit.user === account && Date.now() - hit.at < ROLE_TTL_MS)) {
    let role;
    try { role = await hl.info({ type: 'userRole', user: agent }); } catch (err) { no(`The agent's role couldn't be read from Hyperliquid (${err.message}), so nothing was signed.`, 'hyperliquid_unreadable', 503); }
    const user = String(role?.data?.user || '').toLowerCase();
    if (role?.role !== 'agent' || user !== account) no('Hyperliquid doesn\'t show this agent trading for this account.', 'agent_not_approved', 409);
    roles.set(agent, { user, at: Date.now() });
  }
  return ap;
}

/* ── the market an asset id names ── */

async function marketOf(asset) {
  const dex = markets.dexOfAsset(asset);
  if (dex === null) no('Automatic trading signs perp orders only, never spot.', 'not_perps');
  if (dex === 0) {
    const m = (await markets.markets({ ms: 0 })).find(x => x.asset === asset);
    if (!m) no(`Hyperliquid has no perp market ${asset}.`, 'unknown_market');
    return m;
  }
  const { markets: list } = await markets.hip3({ ms: 0 });
  const m = list.find(x => x.asset === asset);
  if (!m) no(`Hyperliquid shows no HIP-3 market ${asset} on a dex RektBull lists.`, 'unknown_market');
  return m;
}

/**
 * The HIP-3 dexes RektBull lists and trades: Map(index -> name). Opens and leverage changes go only on those reviewed for
 * automatic trading (the relay's { auto: true }, and rules.assess); a close, a stop or a cancel goes on any of them, so
 * taking a dex off HL_AUTO_HIP3_DEXES never strands a position on it (second audit, SG2-5).
 */
async function listedHip3() {
  const { dexes } = await markets.hip3({ ms: 0 });
  return new Map(dexes.filter(d => d.tradable).map(d => [d.index, d.name]));
}

/* ── the 24-hour ledger, read back from Hyperliquid ── */

/** Reads back the opens that can no longer change: what they filled, by their client ids (orderStatus). */
async function settleAccount(account) {
  const band = env.hlAutoPriceBandBps / 10000;
  for (const o of await ledger.unsettled(account)) {
    try {
      const s = await hl.info({ type: 'orderStatus', user: account, oid: o.cloid });
      if (s?.status === 'unknownOid') { await ledger.settle(o.cloid, 0); continue; } // never placed, and past its expiry
      const st = s?.order?.status;
      const ord = s?.order?.order;
      if (!st || !ord || st === 'open' || st === 'triggered') continue;
      const filled = Math.max(0, Number(ord.origSz) - Number(ord.sz));
      if (!Number.isFinite(filled)) continue;
      await ledger.settle(o.cloid, Math.round(filled * Number(o.px_ref) * (1 + band) * 100) / 100);
    } catch (err) {
      logger.warn('signer: an open couldn\'t be read back yet; it counts at its full amount', { cloid: o.cloid, error: err.message });
    }
  }
}

/* ── the checks ── */

const isBuyPxOk = (px, mark, band) => px <= mark * (1 + band + PRICE_SLACK);
const isSellPxOk = (px, mark, band) => px >= mark * (1 - band - PRICE_SLACK);

/** Checks a reduce-only market trigger (a stop-loss or take-profit) against the mark. */
function checkTrigger(o, m, i) {
  const t = o.t.trigger;
  if (!o.r) no(`Order ${i + 1}: automatic stop-losses and take-profits are reduce-only: they only close.`, 'trigger_not_reduce_only');
  if (t.isMarket !== true) no(`Order ${i + 1}: automatic stop-losses and take-profits are market triggers.`);
  const trig = Number(t.triggerPx);
  const px = Number(o.p);
  const mark = m.mark_px;
  // A buy closes a short; a sell closes a long. A take-profit fires on a move in the position's favour, a stop on one
  // against it: either way, never at once.
  const closesLong = !o.b;
  const fires = (t.tpsl === 'tp') === closesLong ? trig > mark : trig < mark;
  if (!fires) no(`Order ${i + 1}: this ${t.tpsl === 'tp' ? 'take-profit' : 'stop-loss'} would fire at once (trigger ${trig}, mark ${mark}). Automatic triggers must wait for the price to move.`, 'trigger_fires_now');
  const ok = o.b ? px <= trig * (1 + TRIGGER_SLIPPAGE + PRICE_SLACK) : px >= trig * (1 - TRIGGER_SLIPPAGE - PRICE_SLACK);
  if (!ok) no(`Order ${i + 1}: its limit (${px}) is over ${TRIGGER_SLIPPAGE * 100}% from its trigger (${trig}).`, 'trigger_too_wide');
}

/**
 * A cancel is signed only for orders this service signed for this account (signer.hl_orders), never one the user placed
 * themselves: their own stop-loss above all (second audit, SG2-3). By client id, it must be recorded; by Hyperliquid's
 * order id, Hyperliquid's own record of the order (orderStatus) must name a client id recorded here, in that market.
 */
async function checkCancels(account, action, checks) {
  for (const [i, x] of action.cancels.entries()) {
    let cloid = action.type === 'cancelByCloid' ? String(x.cloid).toLowerCase() : null;
    const asset = action.type === 'cancelByCloid' ? x.asset : x.a;
    if (action.type === 'cancel') {
      let s;
      try { s = await hl.info({ type: 'orderStatus', user: account, oid: x.o }); } catch (err) { no(`Cancel ${i + 1}: the order couldn't be read from Hyperliquid (${err.message}).`, 'hyperliquid_unreadable', 503); }
      cloid = s?.order?.order?.cloid ? String(s.order.order.cloid).toLowerCase() : null;
      if (!cloid) no(`Cancel ${i + 1}: Hyperliquid shows no automatic order ${x.o} on this account (only orders RektBull's automatic trading placed are cancelled by it).`, 'not_our_order', 422);
    }
    const { rows: [o] } = await ledger.query('SELECT asset FROM signer.hl_orders WHERE account = $1 AND cloid = $2', [account, cloid]);
    checks.push({ check: 'own_order', ok: Boolean(o && o.asset === asset), source: 'the signing service\'s record of the orders it signed' + (action.type === 'cancel' ? ', and Hyperliquid (orderStatus)' : ''), cloid });
    if (!o || o.asset !== asset) no(`Cancel ${i + 1}: automatic trading cancels only orders it placed itself, never the user's own.`, 'not_our_order', 422);
  }
}

/**
 * Records the orders about to be signed (in the signature's transaction): what a later cancel may name. A client id
 * signed before is signed again only in the same market (the trade service sends an exit again as it was), so the
 * record always names the market its client id was signed in, and a cancel by it can't reach another.
 */
async function recordOrders(c, account, agent, orders) {
  for (const o of orders) {
    const cloid = String(o.c).toLowerCase();
    const { rowCount } = await c.query(
      `INSERT INTO signer.hl_orders (account, cloid, agent, asset, reduce_only) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account, cloid) DO NOTHING`, [account, cloid, agent, o.a, Boolean(o.r)]);
    if (rowCount) continue;
    const { rows: [was] } = await c.query('SELECT asset FROM signer.hl_orders WHERE account = $1 AND cloid = $2', [account, cloid]);
    if (was?.asset !== o.a) no('This client order id was signed before, in another market: a client id names one order.', 'cloid_reused', 409);
  }
}

/**
 * An HSM key's signer (hyperliquid/agentKeys.js signerAt), never for a version that ended: one the trade service said it
 * ended, or one this service has seen not enabled in KMS (the owner's one-account stop, a grant's end). That's kept here
 * for good, so enabling the version again in KMS never brings it back (second audit, SG2-7).
 */
async function hsmSigner(keyVersion, agent) {
  const { rows: [e] } = await ledger.query('SELECT why FROM signer.hl_key_ends WHERE key_version = $1', [String(keyVersion)]);
  if (e) no(`This grant's agent key has ended (${e.why}); it never signs again.`, 'agent_key_disabled', 409);
  try {
    return await agentKeys.signerAt(keyVersion, agent);
  } catch (err) {
    if (err.code === 'agent_key_disabled') await endHsmKey({ key_version: keyVersion, why: err.message.replace(/\.$/, '') });
    throw err;
  }
}

/** Records an HSM key version's end (the trade service tells this before it disables one; signer.hl_key_ends). */
async function endHsmKey({ key_version: keyVersion, why = 'ended by the trade service' } = {}) {
  if (!/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/hl-agent-[0-9a-f]{32}\/cryptoKeyVersions\/1$/.test(String(keyVersion || ''))) no('That isn\'t an agent key version.', 'bad_request', 400);
  await ledger.query('INSERT INTO signer.hl_key_ends (key_version, why) VALUES ($1, $2) ON CONFLICT (key_version) DO NOTHING', [keyVersion, String(why).slice(0, 200)]);
  return { ended: true };
}

/**
 * Checks an action and signs it with the agent's key. req: { account, agent, key_id | key_version, action, nonce,
 * expires_after, purpose, terms_issued_at }: key_id names a key this service keeps sealed (signer/keystore.js),
 * key_version an HSM key in KMS (hyperliquid/agentKeys.js), one or the other. Returns { payload, checks }.
 * terms_issued_at: when the terms the trade service holds for this grant were signed; anything that needs terms is
 * signed only when those are the ones here.
 */
async function sign(req, { now = Date.now() } = {}) {
  const account = String(req?.account || '').toLowerCase();
  const agent = String(req?.agent || '').toLowerCase();
  if (!ADDR.test(account) || !ADDR.test(agent)) no('account and agent must be addresses.', 'bad_request', 400);
  const { action, nonce } = req;
  const expiresAfter = req.expires_after;
  if (!Number.isSafeInteger(nonce) || Math.abs(nonce - now) > SIGNATURE_LIFE_MS) no('nonce must be the time now, in milliseconds.', 'bad_request', 400);
  if (!Number.isSafeInteger(expiresAfter) || expiresAfter <= now || expiresAfter > nonce + SIGNATURE_LIFE_MS) no(`expires_after must be within ${SIGNATURE_LIFE_MS / 1000} seconds of the nonce: a signature lives no longer.`, 'bad_request', 400);
  if (!req.key_id === !req.key_version) no('Name the agent\'s key by key_id (sealed here) or key_version (in KMS), one of them.', 'bad_request', 400);
  if (!['order', 'cancel', 'cancelByCloid', 'updateLeverage'].includes(action?.type)) no(`Automatic trading signs orders, cancels and leverage changes only, never "${action?.type}".`, 'action_not_signed');

  // The relay's rules first, on the action as it will be signed (with a stand-in signature: it checks only its form).
  const hip3 = await listedHip3();
  try {
    relay.check({ action, nonce, expiresAfter, signature: { r: '0x01', s: '0x01', v: 27 } }, { wallet: account, auto: true, hip3, now });
  } catch (err) {
    no(err.message, err.code || 'relay_refused', err.status || 422);
  }

  await agentTradesFor(account, agent);
  const stored = await ledger.terms(agent);
  let t = null;
  let ended = false;
  let usedTerms = false; // something below was checked against the terms: signed only while they're still in force
  if (stored) {
    // Checked again as signed: the records hold only what the user's wallet signed.
    const v = terms.verify({ terms: stored.terms, chain_id: Number(stored.chain_id), signature: stored.signature }, { account, agent, now: Math.min(now, Number(stored.terms.validUntil)) });
    if (stored.account !== account) no('The terms stored for this agent are another account\'s.', 'wrong_account', 409);
    // Ended terms stop what needs them (opens, leverage changes); closes, stops and cancels never needed them.
    if (v.terms.validUntil <= now) ended = true;
    else t = v;
  }
  const needTerms = what => {
    if (ended) no('The terms this user signed for automatic trading have ended. Nothing new is opened until they sign again.', 'terms_ended', 409);
    if (!t) no(`${what} needs the user's signed terms for automatic trading. They sign them once on the Perps page.`, 'no_terms', 409);
    // The trade service and this service must agree on which terms are in force: the latest the user signed reached here.
    if (Number(req.terms_issued_at) !== t.terms.issuedAt) no(TERMS_NOT_CURRENT, 'terms_not_current', 409);
    usedTerms = true;
  };
  const band = env.hlAutoPriceBandBps / 10000;
  const checks = [];
  let open = null;

  if (action.type === 'updateLeverage') {
    needTerms('A leverage change');
    const m = await marketOf(action.asset);
    const cap = Math.min(t.terms.maxLeverage, env.hlAutoMaxLeverage, m.max_leverage || 1);
    if (action.isCross) no('Automatic trading uses isolated margin only.', 'not_isolated');
    if (action.leverage > cap) no(`${action.leverage}x is over ${cap}x (the user's cap, RektBull's and ${m.coin}'s).`, 'over_leverage');
  } else if (action.type === 'order') {
    if (action.grouping !== 'na') no('Automatic orders are sent one by one (grouping "na").', 'bad_grouping');
    const opens = action.orders.filter(o => !o.r);
    if (opens.length > 1) no('One automatic open is signed at a time.', 'one_open');
    for (const [i, o] of action.orders.entries()) {
      // Every automatic order carries a client order id, recorded below: so it can be read back, and so a cancel is
      // signed only for an order this service signed (second audit, SG2-3).
      if (!o.c) no(`Order ${i + 1}: an automatic order carries a client order id.`, 'no_cloid');
      const m = await marketOf(o.a);
      const px = Number(o.p);
      if (o.t.trigger) { checkTrigger(o, m, i); continue; }
      if (o.t.limit.tif !== 'Ioc') no(`Order ${i + 1}: automatic orders are immediate-or-cancel.`, 'not_ioc');
      const mark = m.mark_px;
      if (!(mark > 0)) no(`Hyperliquid shows no mark price for ${m.coin} right now.`, 'no_price', 503);
      if (!(o.b ? isBuyPxOk(px, mark, band) : isSellPxOk(px, mark, band))) no(`Order ${i + 1}: its price (${px}) is over ${band * 100}% from ${m.coin}'s mark (${mark}).`, 'outside_band');
      if (o.r) continue; // a close: reduce-only, within the band
      needTerms('Opening a position');
      const side = o.b ? 'long' : 'short';
      if (t.markets && !t.markets.includes(m.coin)) no(`The user's terms cover only ${t.markets.join(', ')}.`, 'market_not_allowed');
      // The book's share exactly (the trade service sizes under it, so a book that thinned a little meanwhile still passes).
      const a = await rules.assess(m, { side, optIns: t.opt_ins, now });
      checks.push(...a.checks);
      const why = rules.why(a);
      if (why) no(`Not opened in ${m.coin}: ${why}.`, a.refusal ? 'market_refused' : 'needs_opt_in', 422, a.checks);
      const notional = Number(o.s) * mark;
      if (notional > t.terms.maxTradeUsd * SIZE_SLACK) no(`$${Math.round(notional)} is over the user's per-trade amount of $${t.terms.maxTradeUsd}.`, 'over_trade_limit');
      if (notional > a.cap_usd) no(`$${Math.round(notional)} is over ${env.hlAutoBookSharePct}% of ${m.coin}'s book within the band ($${a.cap_usd} at most now).`, 'over_book_share', 422, a.checks);
      let lev;
      try { lev = await hl.info({ type: 'activeAssetData', user: account, coin: m.coin }); } catch (err) { no(`The account's leverage on ${m.coin} couldn't be read (${err.message}).`, 'hyperliquid_unreadable', 503); }
      const cap = Math.min(t.terms.maxLeverage, env.hlAutoMaxLeverage, m.max_leverage || 1);
      if (lev?.leverage?.type !== 'isolated' || !(Number(lev.leverage.value) <= cap)) no(`The account's ${m.coin} leverage is ${lev?.leverage?.value ?? '?'}x ${lev?.leverage?.type || ''}; automatic opens need isolated margin at ${cap}x or less.`, 'over_leverage');
      open = { cloid: String(o.c).toLowerCase(), coin: m.coin, notional, mark };
    }
  } else {
    await checkCancels(account, action, checks);
  }

  // The key, checked live before anything is logged: a sealed key is opened only once the signature is logged, below.
  const asKeyError = err => no(err.message, err.code || 'agent_key', err.status || 503);
  const key = req.key_id
    ? await keystore.live(req.key_id, agent).catch(asKeyError)
    : await hsmSigner(req.key_version, agent).catch(asKeyError);
  const opts = { nonce, mainnet: hl.isMainnet(), expiresAfter };
  const digest = H.l1Digest(action, opts);
  const kind = action.type === 'order' ? (open ? 'open' : action.orders.every(o => o.t.trigger) ? 'exits' : 'close') : action.type;
  const signNow = async c => {
    if (action.type === 'order') await recordOrders(c, account, agent, action.orders);
    await ledger.logSignature(c, { agent, account, digest, kind, action, checks, keyVersion: req.key_id ? null : String(req.key_version) });
    await require('../trade/signers').logSignature(agent, digest, `hl:${String(req.purpose || kind).slice(0, 80)}:${action.type}`);
    if (!req.key_id) return H.signL1(key, action, opts);
    // A sealed key is opened here, after both logs, once per signature: KMS's log of its Decrypts never shows more than
    // RektBull logged (hyperliquid/agentKeyAudit.js). It's opened and signed with in a transaction holding its row, so a
    // shred waits for this signature (keystore.open()).
    const withKey = async t => H.signL1(await keystore.open(key, t).catch(asKeyError), action, opts);
    return c ? withKey(c) : ledger.tx(withKey);
  };
  let signature;
  if (open) await settleAccount(account);
  if (usedTerms) {
    // Checked against the terms read above: signed only if they're still the ones in force, and newer terms wait for
    // this signature (their row is held), so a lower cap sent meanwhile is never signed past.
    signature = await ledger.withAccount(account, async c => {
      if (!await ledger.termsStill(c, agent, t.terms.issuedAt)) no(`${TERMS_NOT_CURRENT} Newer terms arrived while this was checked.`, 'terms_not_current', 409);
      if (!open) return signNow(c);
      const used = await ledger.usedToday(c, account);
      if (used + open.notional > t.terms.maxDayUsd * SIZE_SLACK) no(`It would make $${Math.round(used + open.notional)} in 24 hours, over the user's $${t.terms.maxDayUsd} a day.`, 'over_day_limit');
      const { rowCount } = await c.query(
        `INSERT INTO signer.hl_opens (cloid, account, agent, coin, notional_usd, px_ref, expires_at) VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7 / 1000.0))
         ON CONFLICT (cloid) DO NOTHING`, [open.cloid, account, agent, open.coin, Math.round(open.notional * 100) / 100, open.mark, expiresAfter]);
      if (!rowCount) no('This client order id was signed before: every open is signed once.', 'cloid_reused', 409);
      return signNow(c);
    });
  } else {
    // In one transaction with its records (the orders, the signature): none without the other.
    signature = await ledger.tx(c => signNow(c));
  }
  const payload = { action, nonce, signature, expiresAfter };
  return { payload: relay.check(payload, { wallet: account, auto: true, hip3, now }).payload, checks };
}

const TERMS_NOT_CURRENT = 'The terms the trade service holds for this grant aren\'t the ones the user last sent here: nothing that needs terms is signed until they agree (the user signs them again on the Perps page).';

/**
 * Stores terms the user signed (sent on by the API as they arrive). Refused unless signed by the account's own wallet,
 * just now, for an agent Hyperliquid shows that account approving.
 */
async function receiveTerms(body, { now = Date.now() } = {}) {
  const account = String(body?.terms?.account || '').toLowerCase();
  if (!ADDR.test(account)) no('The terms name no account.', 'bad_request', 400);
  const v = terms.verify(body, { account, now, fresh: true });
  const agent = v.terms.agent.toLowerCase();
  await agentTradesFor(account, agent);
  const r = await ledger.storeTerms({ agent, account, terms: v.terms, chainId: v.chainId, signature: v.signature });
  if (!r.stored && Number(r.current?.issued_at) !== v.terms.issuedAt) no('Newer terms are already in place for this agent.', 'older_terms', 409);
  return { stored: true, terms: terms.present(v.terms) };
}

/** The terms in force for an agent, as the API shows them, or null. */
async function currentTerms(agent) {
  const r = await ledger.terms(String(agent || '').toLowerCase());
  return r ? terms.present(r.terms) : null;
}

module.exports = { sign, receiveTerms, currentTerms, settleAccount, agentTradesFor, endHsmKey, SignRefused, SIGNATURE_LIFE_MS, _roles: roles };
