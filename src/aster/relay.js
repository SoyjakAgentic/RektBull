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
 * RektBull's rate (ASTER_BUILDER_FEE_RATE); one that can only close (reduceOnly or closePosition) may go without, so
 * a position can always be closed. With none set, orders carry no builder. Stop and take-profit orders must be
 * reduce-only or close the position, so they can close it but never open one.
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
const NUM = /^\d+(\.\d+)?$/;

class RelayRefused extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}
const bad = m => { throw new RelayRefused(m); };

/** What each action is: Aster's method and path, who signs it, and the parameters it may carry (in any order). */
const ACTIONS = {
  order: { method: 'POST', path: '/fapi/v3/order', kind: 'agent', keys: ['symbol', 'side', 'type', 'quantity', 'price', 'timeInForce', 'reduceOnly', 'stopPrice', 'closePosition', 'workingType', 'newClientOrderId', 'builder', 'feeRate'] },
  cancel: { method: 'DELETE', path: '/fapi/v3/order', kind: 'agent', keys: ['symbol', 'orderId', 'origClientOrderId'] },
  leverage: { method: 'POST', path: '/fapi/v3/leverage', kind: 'agent', keys: ['symbol', 'leverage'] },
  marginType: { method: 'POST', path: '/fapi/v3/marginType', kind: 'agent', keys: ['symbol', 'marginType'] },
  balance: { method: 'GET', path: '/fapi/v3/balance', kind: 'read', keys: [] },
  positions: { method: 'GET', path: '/fapi/v3/positionRisk', kind: 'read', keys: ['symbol'] },
  openOrders: { method: 'GET', path: '/fapi/v3/openOrders', kind: 'read', keys: ['symbol'] },
  agents: { method: 'GET', path: '/fapi/v3/agent', kind: 'read', keys: [] },
  builders: { method: 'GET', path: '/fapi/v3/builder', kind: 'read', keys: [] },
  approveAgent: { method: 'POST', path: '/fapi/v3/approveAgent', kind: 'user', primary: 'ApproveAgent', keys: ['agentName', 'agentAddress', 'ipWhitelist', 'expired', 'canSpotTrade', 'canPerpTrade', 'canWithdraw'] },
  approveBuilder: { method: 'POST', path: '/fapi/v3/approveBuilder', kind: 'user', primary: 'ApproveBuilder', keys: ['builder', 'maxFeeRate', 'builderName'] },
  delAgent: { method: 'DELETE', path: '/fapi/v3/agent', kind: 'user', primary: 'DelAgent', keys: ['agentAddress'] },
  delBuilder: { method: 'DELETE', path: '/fapi/v3/builder', kind: 'user', primary: 'DelBuilder', keys: ['builder'] },
};
/** What may open or add risk: stopped by a region block or the service switch. */
const RISKY = new Set(['leverage', 'marginType', 'approveAgent', 'approveBuilder']);

const builder = () => (env.asterBuilderAddress ? { address: env.asterBuilderAddress, rate: env.asterBuilderFeeRate } : null);

/** The request as sent, its parameters in order (duplicates refused: what Aster reads must be what was checked). */
function parse(signed) {
  if (typeof signed !== 'string' || signed.length > 4000) bad('That isn\'t a signed Aster request');
  const pairs = signed.split('&').map(p => { const i = p.indexOf('='); return i < 0 ? bad('That isn\'t a signed Aster request') : [p.slice(0, i), p.slice(i + 1)]; });
  const params = {};
  for (const [k, v] of pairs) {
    if (Object.prototype.hasOwnProperty.call(params, k)) bad(`"${k}" appears twice`);
    if (!/^[A-Za-z0-9._-]*$/.test(k) || !/^[A-Za-z0-9._-]*$/.test(v)) bad('That request holds characters RektBull doesn\'t relay');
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
function checkOrder(p, markets) {
  if (!markets.has(p.symbol)) throw new RelayRefused(`${p.symbol || 'That market'} isn't an Aster perp RektBull lists.`, 422, 'market_not_relayed');
  if (!['BUY', 'SELL'].includes(p.side)) bad('side is BUY or SELL');
  const TYPES = ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'];
  if (!TYPES.includes(p.type)) bad(`type is one of ${TYPES.join(', ')}`);
  const closes = p.reduceOnly === 'true' || p.closePosition === 'true';
  if (p.closePosition !== undefined && !['true', 'false'].includes(p.closePosition)) bad('closePosition is true or false');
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
  const b = builder();
  if (!b) {
    if (p.builder !== undefined || p.feeRate !== undefined) throw new RelayRefused('No builder is set on this server, so orders carry none.', 422, 'wrong_builder');
  } else if (p.builder === undefined && p.feeRate === undefined) {
    if (!closes) throw new RelayRefused(`Orders through RektBull carry its builder fee (${b.rate} of each fill). Only an order that can only close may go without.`, 422, 'builder_required');
  } else if (p.builder !== b.address || p.feeRate !== b.rate) {
    throw new RelayRefused(`An order may name only RektBull's builder (${b.address}) at exactly its rate (${b.rate}).`, 422, 'wrong_builder');
  }
  return { opens: !closes };
}

/**
 * Checks one signed request for the signed-in wallet. Returns { action, method, path, kind, opens } for send().
 * ctx: { wallet, markets: Set of symbols }.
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
      if (p.ipWhitelist !== '') bad('No IP list: the browser\'s address changes');
      if (!/^[A-Za-z0-9-]{1,32}$/.test(p.agentName)) bad('agentName is up to 32 letters, numbers and dashes');
      if (!ADDR.test(p.agentAddress)) bad('agentAddress is an address');
      const exp = Number(p.expired);
      if (!(exp > Date.now() && exp <= Date.now() + A.MAX_AGENT_DAYS * DAY)) throw new RelayRefused(`A trading key lasts at most ${A.MAX_AGENT_DAYS} days.`, 422, 'agent_too_long');
    }
    if (action === 'approveBuilder') {
      const b = builder();
      if (!b) throw new RelayRefused('No builder is set on this server.', 422, 'wrong_builder');
      if (p.builder !== b.address || p.maxFeeRate !== b.rate) throw new RelayRefused(`A fee approval is carried only for RektBull's builder (${b.address}) at its rate (${b.rate}).`, 422, 'wrong_builder');
    }
    if ((action === 'delAgent' && !ADDR.test(p.agentAddress)) || (action === 'delBuilder' && !ADDR.test(p.builder))) bad('That isn\'t an address');
  } else {
    const own = checkShape(p, a, ['asterChain', 'user', 'signer', 'nonce', 'signature']);
    if (!ADDR.test(p.signer)) bad('signer is the trading key\'s address');
    if (!SIG.test(p.signature)) bad('That isn\'t a signature');
    for (const k of own) if (p[k] === '') bad(`${k} is empty`);
    if (action === 'order') ({ opens } = checkOrder(p, ctx.markets));
    if (action === 'cancel' && !(p.symbol && (/^\d+$/.test(p.orderId || '') || p.origClientOrderId))) bad('A cancel names the market and the order');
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

module.exports = { check, relay, parse, builder, ACTIONS, RISKY, RelayRefused };
