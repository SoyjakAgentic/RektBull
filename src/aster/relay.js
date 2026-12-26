/**
 * The relay for the Aster page (docs/ASTER.md): it passes a request that is ALREADY SIGNED on to Aster, so the
 * rules below hold on the server, not only in the page. It never signs, and it never receives a key.
 *
 * What it will carry:
 *   - from the trading key in the user's browser: orders, cancels, leverage and margin-type changes, and reading the
 *     account (balances, positions, open orders, the approved key and builder);
 *   - from the user's own wallet: approving a trading key (perps only: never spot, never withdrawals, no IP list,
 *     at most MAX_AGENT_DAYS), approving RektBull's builder fee (only RektBull's address, at exactly its rate), and
 *     revoking either (always).
 * Each must be for the wallet signed in here. Everything else is refused, whatever is signed: withdrawals, transfers
 * (to spot, to sub-accounts or anyone), and any endpoint not named here. Deposits and withdrawals are made on Aster.
 *
 * The fee (docs/PAYMENTS.md): with a builder address set, an order must name only RektBull's builder, at exactly
 * RektBull's rate (ASTER_BUILDER_FEE_RATE); one that can only close (reduceOnly, or closePosition on a stop or take-profit: closePosition on anything else is
 * refused) may go without, so
 * a position can always be closed. With none set, orders carry no builder. Stop and take-profit orders must be
 * reduce-only or close the position, so they can close it but never open one.
 * The rates on trades RektBull decides (automatic and copy trading, src/aster/auto.js: ASTER_AUTO_FEE_RATE, 0.05%, on
 * any of them; ASTER_AUTO_PROFIT_CLOSE_FEE_RATE, 0.10%, only on one that can only close) are accepted only when the
 * trade service itself checks its orders ({ auto: true }), never from the page. A fee approval may be for RektBull's
 * own rate, or for the highest of these (so automatic closes at a profit can carry theirs).
 *
 * An account's own RektBull key ("rektbull-auto", aster/agentKeys.js; the owner's exception, CLAUDE.md) may be approved
 * only through the automatic-trading grant ({ autoGrant: true, agent }): perps only, never withdrawals, locked to
 * RektBull's own outbound address (ASTER_AGENT_IP_WHITELIST), for an hour to 30 days. An approval of any RektBull key
 * outside it ({ ourKey: true }) is refused.
 *
 * Region blocks and the service switch stop what opens or adds risk (opening orders, leverage and margin changes,
 * approving a trading key), never closing, cancelling, revoking or reading.
 */
const env = require('../config/env');
const aster = require('../providers/aster');
const A = require('../../public/aster-core.js');

const DAY = 86400000;
const SIG = /^0x[0-9a-fA-F]{130}$/;
const ADDR = /^0x[0-9a-f]{40}$/;
const HOUR = 3600000;
const NUM = /^\d+(\.\d+)?$/;

class RelayRefused extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}
const bad = m => { throw new RelayRefused(m); };

/** What each action is: Aster's method and path, who signs it, and the parameters it may carry (in any order). */
const ACTIONS = {
  order: { method: 'POST', path: '/fapi/v3/order', kind: 'agent', keys: ['symbol', 'side', 'type', 'quantity', 'price', 'timeInForce', 'reduceOnly', 'stopPrice', 'closePosition', 'workingType', 'newClientOrderId', 'newOrderRespType', 'builder', 'feeRate'] },
  queryOrder: { method: 'GET', path: '/fapi/v3/order', kind: 'read', keys: ['symbol', 'orderId', 'origClientOrderId'] },
  cancel: { method: 'DELETE', path: '/fapi/v3/order', kind: 'agent', keys: ['symbol', 'orderId', 'origClientOrderId'] },
  leverage: { method: 'POST', path: '/fapi/v3/leverage', kind: 'agent', keys: ['symbol', 'leverage'] },
  marginType: { method: 'POST', path: '/fapi/v3/marginType', kind: 'agent', keys: ['symbol', 'marginType'] },
  balance: { method: 'GET', path: '/fapi/v3/balance', kind: 'read', keys: [] },
  positions: { method: 'GET', path: '/fapi/v3/positionRisk', kind: 'read', keys: ['symbol'] },
  openOrders: { method: 'GET', path: '/fapi/v3/openOrders', kind: 'read', keys: ['symbol'] },
  userTrades: { method: 'GET', path: '/fapi/v3/userTrades', kind: 'read', keys: ['symbol', 'startTime', 'endTime', 'limit'] },
  agents: { method: 'GET', path: '/fapi/v3/agent', kind: 'read', keys: [] },
  builders: { method: 'GET', path: '/fapi/v3/builder', kind: 'read', keys: [] },
  approveAgent: { method: 'POST', path: '/fapi/v3/approveAgent', kind: 'user', primary: 'ApproveAgent', keys: ['agentName', 'agentAddress', 'ipWhitelist', 'expired', 'canSpotTrade', 'canPerpTrade', 'canWithdraw'] },
  approveBuilder: { method: 'POST', path: '/fapi/v3/approveBuilder', kind: 'user', primary: 'ApproveBuilder', keys: ['builder', 'maxFeeRate', 'builderName'] },
  updateBuilder: { method: 'POST', path: '/fapi/v3/updateBuilder', kind: 'user', primary: 'UpdateBuilder', keys: ['builder', 'maxFeeRate'] },
  delAgent: { method: 'DELETE', path: '/fapi/v3/agent', kind: 'user', primary: 'DelAgent', keys: ['agentAddress'] },
  delBuilder: { method: 'DELETE', path: '/fapi/v3/builder', kind: 'user', primary: 'DelBuilder', keys: ['builder'] },
};
/** What may open or add risk: stopped by a region block or the service switch. */
const RISKY = new Set(['leverage', 'marginType', 'approveAgent', 'approveBuilder', 'updateBuilder']);

const builder = () => (env.asterBuilderAddress ? { address: env.asterBuilderAddress, rate: env.asterBuilderFeeRate } : null);
/** The rates on trades RektBull decides: to open (any of them), and to close at a profit. */
const decidedRates = () => ({ open: env.asterAutoFeeRate, profitClose: env.asterAutoProfitCloseFeeRate });
/** What a fee approval may be for: RektBull's own rate, or the highest of its rates (for automatic trading). */
const approvableRates = () => [...new Set([env.asterBuilderFeeRate, env.asterAutoProfitCloseFeeRate])];

/** The request as sent, its parameters in order (duplicates refused: what Aster reads must be what was checked). */
function parse(signed) {
  if (typeof signed !== 'string' || signed.length > 4000) bad('That isn\'t a signed Aster request');
  const pairs = signed.split('&').map(p => { const i = p.indexOf('='); return i < 0 ? bad('That isn\'t a signed Aster request') : [p.slice(0, i), p.slice(i + 1)]; });
  // No prototype: a name every object has (__proto__, constructor) is a parameter like any other, so the shape check
  // sees it and refuses it, rather than it reaching Aster unchecked.
  const params = Object.create(null);
  for (const [k, v] of pairs) {
    if (Object.prototype.hasOwnProperty.call(params, k)) bad(`"${k}" appears twice`);
    if (!/^[A-Za-z0-9._-]*$/.test(k) || !/^[A-Za-z0-9._,/-]*$/.test(v)) bad('That request holds characters RektBull doesn\'t relay');
    params[k] = v;
  }
  return params;
}

/** A request's own parameters: only those the action takes, then Aster's own fields in Aster's order. */
function checkShape(params, a, tail) {
  const keys = Object.keys(params);
  const own = keys.slice(0, keys.length - tail.length);
  if (keys.slice(-tail.length).join() !== tail.join()) bad(`A signed request ends with ${tail.join(', ')}`);
  for (const k of own) if (!a.keys.includes(k)) throw new RelayRefused(`${k}: RektBull doesn't relay that to Aster`, 422, 'not_relayed');
  return own;
}

/** The order's rules: listed market, known types, stops that only close, RektBull's fee or none. */
function checkOrder(p, markets, auto = false) {
  if (!markets.has(p.symbol)) throw new RelayRefused(`${p.symbol || 'That market'} isn't an Aster perp RektBull lists.`, 422, 'market_not_relayed');
  if (!['BUY', 'SELL'].includes(p.side)) bad('side is BUY or SELL');
  const TYPES = ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'];
  if (!TYPES.includes(p.type)) bad(`type is one of ${TYPES.join(', ')}`);
  if (p.closePosition !== undefined && !['true', 'false'].includes(p.closePosition)) bad('closePosition is true or false');
  // closePosition is Aster's flag of stop orders alone: on any other order it's refused, never taken for a close (so it
  // can't excuse an order from the builder fee). Automatic orders never carry it (second audit, SG2-2).
  const trigger = p.type === 'STOP_MARKET' || p.type === 'TAKE_PROFIT_MARKET';
  if (p.closePosition !== undefined && (auto || !trigger)) bad(auto ? 'automatic orders never carry closePosition: a close is reduce-only' : 'closePosition goes only on a stop or take-profit');
  const closes = p.reduceOnly === 'true' || (trigger && p.closePosition === 'true');
  if (p.reduceOnly !== undefined && !['true', 'false'].includes(p.reduceOnly)) bad('reduceOnly is true or false');
  if (p.closePosition !== 'true' && !NUM.test(p.quantity || '')) bad('quantity is a number');
  if (p.type === 'LIMIT') {
    if (!NUM.test(p.price || '')) bad('a limit order has a price');
    if (!['GTC', 'IOC', 'FOK', 'GTX'].includes(p.timeInForce)) bad('timeInForce is GTC, IOC, FOK or GTX');
  } else if (p.price !== undefined || p.timeInForce !== undefined) bad('only a limit order has a price and timeInForce');
  if (p.type === 'STOP_MARKET' || p.type === 'TAKE_PROFIT_MARKET') {
    if (!NUM.test(p.stopPrice || '')) bad('a stop or take-profit has a stopPrice');
    if (!closes) throw new RelayRefused('A stop or take-profit must be reduce-only or close the position: it can close a position, never open one.', 422, 'trigger_not_reduce_only');
    if (p.workingType !== undefined && !['MARK_PRICE', 'CONTRACT_PRICE'].includes(p.workingType)) bad('workingType is MARK_PRICE or CONTRACT_PRICE');
  } else if (p.stopPrice !== undefined || p.workingType !== undefined) bad('only a stop or take-profit has a stopPrice');
  if (p.newClientOrderId !== undefined && !/^[A-Za-z0-9._-]{1,36}$/.test(p.newClientOrderId)) bad('newClientOrderId is up to 36 plain characters');
  if (p.newOrderRespType !== undefined && !['ACK', 'RESULT'].includes(p.newOrderRespType)) bad('newOrderRespType is ACK or RESULT');
  const b = builder();
  if (!b) {
    if (p.builder !== undefined || p.feeRate !== undefined) throw new RelayRefused('No builder is set on this server, so orders carry none.', 422, 'wrong_builder');
  } else if (p.builder === undefined && p.feeRate === undefined) {
    if (!closes) throw new RelayRefused(`Orders through RektBull carry its builder fee (${b.rate} of each fill). Only an order that can only close may go without.`, 422, 'builder_required');
  } else if (p.builder !== b.address || !(p.feeRate === b.rate || (auto && (p.feeRate === decidedRates().open || (closes && p.feeRate === decidedRates().profitClose))))) {
    throw new RelayRefused(`An order may name only RektBull's builder (${b.address}) at exactly its rate (${b.rate}).`, 422, 'wrong_builder');
  }
  return { opens: !closes };
}

/**
 * Checks one signed request for the signed-in wallet. Returns { action, method, path, kind, opens } for send().
 * ctx: { wallet, markets: Set of symbols, autoGrant and agent (the grant's own key), ourKey (the approval names one of
 * RektBull's Aster keys: refused unless autoGrant) }.
 */
function check(action, signed, ctx) {
  const a = ACTIONS[action];
  if (!a) throw new RelayRefused('RektBull relays only orders, cancels, leverage and margin changes, reading the account, and approving or revoking a trading key or its builder fee. Withdrawals and transfers are made on Aster itself.', 422, 'not_relayed');
  const p = parse(signed);
  const wallet = String(ctx.wallet || '').toLowerCase();
  const chain = A.NETWORKS[aster.network()].asterChain;
  let opens = false;
  if (a.kind === 'user') {
    const own = checkShape(p, a, ['asterChain', 'user', 'nonce', 'signature', 'signatureChainId']);
    if (own.join() !== a.keys.join()) bad(`${action} carries ${a.keys.join(', ')}, in that order`);
    if (p.signatureChainId !== String(A.USER_CHAIN_ID)) bad(`signatureChainId is ${A.USER_CHAIN_ID}`);
    if (!SIG.test(p.signature)) bad('That isn\'t a signature');
    let signer;
    try { signer = A.recoverUser(a.primary, p); } catch { bad('The signature couldn\'t be read'); }
    if (signer !== p.user) throw new RelayRefused('The signature isn\'t from the wallet the request names.', 403, 'wrong_signer');
    if (action === 'approveAgent') {
      if (p.canWithdraw !== 'false' || p.canSpotTrade !== 'false' || p.canPerpTrade !== 'true') throw new RelayRefused('A trading key RektBull carries trades perps and nothing else: never spot, never withdrawals.', 422, 'agent_too_broad');
      if (!/^[A-Za-z0-9-]{1,32}$/.test(p.agentName)) bad('agentName is up to 32 letters, numbers and dashes');
      if (!ADDR.test(p.agentAddress)) bad('agentAddress is an address');
      const exp = Number(p.expired);
      if (ctx.autoGrant || ctx.ourKey) {
        // One of RektBull's own keys (aster/agentKeys.js): only through the automatic-trading grant, for the account's own
        // key, locked to RektBull's outbound address, 30 days at most.
        if (!ctx.autoGrant) throw new RelayRefused('RektBull\'s automatic-trading keys are approved from the Automatic trading section, with your terms.', 422, 'use_auto_grant');
        if (!ctx.agent || p.agentAddress !== ctx.agent) throw new RelayRefused('This approval names a key that isn\'t this account\'s open RektBull key.', 422, 'wrong_agent');
        if (p.agentName !== A.AUTO_AGENT_NAME) bad(`RektBull's key is approved under the name ${A.AUTO_AGENT_NAME}`);
        if (!env.asterAgentIpWhitelist || p.ipWhitelist !== env.asterAgentIpWhitelist) throw new RelayRefused('RektBull\'s key is approved only locked to RektBull\'s own outbound address.', 422, 'ip_lock_required');
        if (!(exp >= Date.now() + HOUR && exp <= Date.now() + A.MAX_AUTO_DAYS * DAY + 10 * 60000)) throw new RelayRefused(`RektBull's key is approved for an hour to ${A.MAX_AUTO_DAYS} days.`, 422, 'agent_too_long');
      } else {
        if (p.agentName === A.AUTO_AGENT_NAME) bad(`${A.AUTO_AGENT_NAME} is the name of RektBull's own key`);
        if (p.ipWhitelist !== '') bad('No IP list: the browser\'s address changes');
        if (!(exp > Date.now() && exp <= Date.now() + A.MAX_AGENT_DAYS * DAY)) throw new RelayRefused(`A trading key lasts at most ${A.MAX_AGENT_DAYS} days.`, 422, 'agent_too_long');
      }
    }
    if (action === 'approveBuilder' || action === 'updateBuilder') {
      const b = builder();
      if (!b) throw new RelayRefused('No builder is set on this server.', 422, 'wrong_builder');
      if (p.builder !== b.address || !approvableRates().includes(p.maxFeeRate)) throw new RelayRefused(`A fee approval is carried only for RektBull's builder (${b.address}) at its rate (${approvableRates().join(' or ')}).`, 422, 'wrong_builder');
    }
    if ((action === 'delAgent' && !ADDR.test(p.agentAddress)) || (action === 'delBuilder' && !ADDR.test(p.builder))) bad('That isn\'t an address');
  } else {
    const own = checkShape(p, a, ['asterChain', 'user', 'signer', 'nonce', 'signature']);
    if (!ADDR.test(p.signer)) bad('signer is the trading key\'s address');
    if (!SIG.test(p.signature)) bad('That isn\'t a signature');
    for (const k of own) if (p[k] === '') bad(`${k} is empty`);
    if (action === 'order') ({ opens } = checkOrder(p, ctx.markets, !!ctx.auto));
    if ((action === 'cancel' || action === 'queryOrder') && !(p.symbol && (/^\d+$/.test(p.orderId || '') || p.origClientOrderId))) bad(`A ${action === 'cancel' ? 'cancel' : 'lookup'} names the market and the order`);
    if (action === 'userTrades' && !(p.symbol && /^\d{13}$/.test(p.startTime || '') && /^\d{13}$/.test(p.endTime || '') && Number(p.endTime) > Number(p.startTime)
      && Number(p.endTime) - Number(p.startTime) <= 7 * DAY && /^\d{1,4}$/.test(p.limit || '') && Number(p.limit) <= 1000)) bad('A trades read names the market, a start and an end at most 7 days apart, and a limit of at most 1000');
    if (action === 'leverage' && !(ctx.markets.has(p.symbol) && /^\d+$/.test(p.leverage) && Number(p.leverage) >= 1 && Number(p.leverage) <= 125)) bad('leverage is a listed market and a whole number from 1 to 125');
    if (action === 'marginType' && !(ctx.markets.has(p.symbol) && ['ISOLATED', 'CROSSED'].includes(p.marginType))) bad('marginType is ISOLATED or CROSSED, on a listed market');
  }
  if (p.asterChain !== chain) bad(`asterChain is ${chain}`);
  if (!ADDR.test(p.user) || p.user !== wallet) throw new RelayRefused('That request is for a different wallet from the one signed in here.', 403, 'wrong_user');
  if (!/^\d{13,19}$/.test(p.nonce)) bad('nonce is a time in microseconds');
  return { action, method: a.method, path: a.path, kind: a.kind, opens: opens || RISKY.has(action) };
}

/** Checks, then sends on: Aster's own answer. */
async function relay(action, signed, ctx) {
  const c = check(action, signed, ctx);
  if (c.opens && ctx.refuseIfBlocked) await ctx.refuseIfBlocked();
  return { checked: c, result: await aster.send({ method: c.method, path: c.path, signed, kind: c.kind === 'user' ? 'user' : c.kind }) };
}

module.exports = { check, relay, parse, builder, decidedRates, approvableRates, ACTIONS, RISKY, RelayRefused };
