/**
 * The relay for the Perps page: it passes an action that is ALREADY SIGNED on
 * to Hyperliquid. It exists so the rules below hold on the server, not only
 * in the page; it never signs, and it never receives a key (a signature can't
 * be turned back into one).
 *
 * What it will carry:
 *   - orders, cancels, leverage and isolated-margin changes, signed by the
 *     agent key that lives in the user's browser;
 *   - approveAgent and approveBuilderFee, signed by the user's own wallet,
 *     and only when that wallet is the one signed in here.
 *   - sendAsset, signed by the user's own wallet, only to move their own USDC
 *     between their own perp dexes (Hyperliquid's and a HIP-3 dex RektBull
 *     lists, each with its own margin): to the signer's own address, never
 *     to spot, a subaccount or anyone else.
 * What it refuses, whatever is signed: withdrawals, transfers to anyone else
 * and every other action. Deposits and withdrawals are made on Hyperliquid itself.
 *
 * HIP-3 markets (docs/HYPERLIQUID.md "HIP-3 markets"): orders, cancels and
 * leverage changes may name a HIP-3 market (asset 100000 + dex × 10000 + i)
 * only on a dex RektBull lists and trades (ctx.hip3); from the trade service
 * ({ auto: true }) only on one also reviewed for automatic trading (HL_AUTO_HIP3_DEXES).
 *
 * Trigger orders (take-profit and stop-loss) must be reduce-only, so they can
 * close a position but never open one.
 *
 * The fee (docs/PAYMENTS.md): an order may name only RektBull's builder
 * address, at exactly RektBull's rate, and a fee approval is carried only for
 * that address and at most that rate. With no builder address set, orders
 * carry no builder field. An order that can only close (reduce-only) may go
 * without the fee, so a position can always be closed.
 * The one other rate is the proposal fee (HL_PROPOSAL_FEE_TENTHS_BPS): an
 * order may carry it only when the request names a live proposal of the
 * signed-in account's: a protection proposal (hyperliquid/protect.js), whose
 * orders must all be reduce-only in its market, or an entry proposal
 * (hyperliquid/entries.js), whose orders must be exactly the ones proposed. A fee approval may be for up to the
 * higher of the two rates; the user's own orders still carry the lower one.
 * The other two are on the orders RektBull itself decides (hyperliquid/auto.js,
 * the AI's and copy trading's): HL_AUTO_FEE_TENTHS_BPS (0.05%) on any of them,
 * and HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS (0.10%) only on reduce-only orders
 * (a close at a profit). Both are accepted only when the trade service itself
 * checks the orders ({ auto: true }), never from a request the Perps page
 * sends. A fee approval may be for up to the highest of RektBull's rates.
 */
const env = require('../config/env');
const hl = require('../providers/hyperliquid');
const H = require('../../public/hl-core.js');

const L1 = ['order', 'cancel', 'cancelByCloid', 'updateLeverage', 'updateIsolatedMargin'];
const USER = ['approveAgent', 'approveBuilderFee', 'sendAsset'];
const MAX_ORDERS = 20;
const DAY = 86400000;

class RelayRefused extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}
const bad = m => { throw new RelayRefused(m); };

const isHex = (v, bytes) => typeof v === 'string' && new RegExp(`^0x[0-9a-fA-F]{${bytes ? bytes * 2 : '1,64'}}$`).test(v);
const isAddr = v => isHex(v, 20);
const isNum = v => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
const only = (obj, keys, what) => { for (const k of Object.keys(obj)) if (!keys.includes(k)) bad(`${what} has a field RektBull doesn't relay: ${k}`); };

/**
 * Whether `a` is a perp market an action may name: one of Hyperliquid's own (0 to 9999; 10000 and up are spot pairs),
 * or a HIP-3 market on a dex RektBull lists and trades (hip3: Map(index -> name)), never for the trade service.
 */
function checkAsset(a, what, hip3, auto) {
  if (!Number.isInteger(a) || a < 0) bad(`${what}: the asset must be a perp market's id`);
  if (a < 10000) return;
  const dex = a >= 100000 ? Math.floor((a - 100000) / 10000) : null;
  if (dex === null || !hip3 || !hip3.has(dex)) throw new RelayRefused(`${what}: this isn't a perp market RektBull trades (spot pairs, and HIP-3 dexes RektBull doesn't list, aren't relayed).`, 422, 'market_not_relayed');
  // Automatic trading: only on a HIP-3 dex RektBull reviewed for it (HL_AUTO_HIP3_DEXES), with the market rules of
  // hyperliquid/rules.js checked by the signing service before it signs.
  if (auto && !env.hlAutoHip3Dexes.includes(hip3.get(dex))) throw new RelayRefused(`${what}: RektBull's automatic trading opens only on Hyperliquid's own perps and the HIP-3 dexes it reviewed for it (${env.hlAutoHip3Dexes.join(', ') || 'none'}).`, 422, 'hip3_not_automatic');
}

function checkOrder(o, i, hip3, auto) {
  const what = `order ${i + 1}`;
  if (!o || typeof o !== 'object') bad(`${what} isn't an order`);
  only(o, ['a', 'b', 'p', 's', 'r', 't', 'c'], what);
  checkAsset(o.a, what, hip3, auto && !o.r); // reviewed for automatic trading: what opens (a close always goes; SG2-5)
  if (typeof o.b !== 'boolean' || typeof o.r !== 'boolean') bad(`${what}: b and r must be true or false`);
  if (!isNum(o.p) || !isNum(o.s)) bad(`${what}: price and size must be positive numbers, as strings`);
  if (o.c !== undefined && !isHex(o.c, 16)) bad(`${what}: c must be a 16-byte hex id`);
  const t = o.t || {};
  if (t.limit && !t.trigger) {
    if (!H.TIFS.includes(t.limit.tif)) bad(`${what}: tif must be one of ${H.TIFS.join(', ')}`);
  } else if (t.trigger && !t.limit) {
    if (typeof t.trigger.isMarket !== 'boolean' || !isNum(t.trigger.triggerPx) || !['tp', 'sl'].includes(t.trigger.tpsl)) bad(`${what}: a trigger needs isMarket, triggerPx and tpsl (tp or sl)`);
    if (!o.r) throw new RelayRefused(`${what}: a take-profit or stop-loss must be reduce-only, so it can only close a position.`, 422, 'not_reduce_only');
  } else bad(`${what}: t must be a limit or a trigger`);
}

/** RektBull's builder code: { b: address, f: tenths of a basis point }, or null when no address is set. */
const builder = () => (env.hlBuilderAddress && env.hlBuilderFeeTenthsBps > 0 ? { b: env.hlBuilderAddress, f: env.hlBuilderFeeTenthsBps } : null);

/** The fees on the orders RektBull decides: to open (and on any of them), and to close at a profit. */
const decidedRates = () => { const ours = builder(); return ours ? { open: Math.max(ours.f, env.hlAutoFeeTenthsBps), profitClose: Math.max(ours.f, env.hlAutoFeeTenthsBps, env.hlAutoProfitCloseFeeTenthsBps) } : null; };
/** The most a fee approval may be for: the highest of RektBull's rates. */
const maxApproval = () => { const ours = builder(); return ours ? Math.max(ours.f, env.hlProposalFeeTenthsBps, decidedRates().profitClose) : 0; };
/** The fee to open on an order RektBull decides, as a builder field, or null when no builder address is set. */
const autoBuilder = () => { const r = decidedRates(); return r ? { b: builder().b, f: r.open } : null; };
/** The fee to close at a profit on an order RektBull decides. */
const profitCloseBuilder = () => { const r = decidedRates(); return r ? { b: builder().b, f: r.profitClose } : null; };

function checkBuilder(action, opens, proposal, auto = false) {
  const ours = builder();
  const b = action.builder;
  if (b !== undefined) {
    if (!b || typeof b !== 'object' || !isAddr(b.b) || !Number.isInteger(b.f)) bad('builder must be { b: address, f: tenths of a basis point }');
    if (!ours || b.b.toLowerCase() !== ours.b) throw new RelayRefused('This order names a builder that isn\'t RektBull\'s. RektBull only relays orders that pay its own builder address, or none.', 422, 'wrong_builder');
    // The decided-order fees: only on the trade service's own orders; the profit-close one only on reduce-only orders.
    const decided = auto && (b.f === decidedRates().open || (b.f === decidedRates().profitClose && action.orders.every(o => o.r === true)));
    if (b.f !== ours.f && !decided) {
      // The proposal fee: on a live protection proposal's reduce-only orders in its market, or on exactly the orders
      // of a live entry proposal (hyperliquid/entries.js), nothing changed but the client order ids.
      // Compared with keys sorted: the proposal's orders come back from Postgres JSONB with its own key order.
      const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).filter(k => k !== 'c' && v[k] !== undefined).sort().map(k => [k, canon(v[k])])) : v);
      const same = (x, y) => JSON.stringify(canon(x)) === JSON.stringify(canon(y));
      const fits = proposal && b.f === proposal.fee_tenths_bps && (proposal.kind === 'entry'
        ? action.grouping === 'normalTpsl' && action.orders.length === proposal.orders.length && action.orders.every((o, i) => same(o, proposal.orders[i]))
        : action.orders.every(o => o.r === true && o.a === proposal.asset));
      const why = !proposal ? '' : proposal.kind === 'entry' ? ': an entry proposal\'s fee is only for its orders exactly as proposed' : ': a proposal\'s fee is only for its own reduce-only orders, in its market';
      if (!fits) throw new RelayRefused(`This order's fee (${H.feeRate(b.f)}) isn't RektBull's (${H.feeRate(ours.f)})${why}.`, 422, 'wrong_fee');
    }
  } else if (ours && opens) {
    throw new RelayRefused(`Orders sent through RektBull carry its ${H.feeRate(ours.f)} fee on what fills. This one has no builder field.`, 422, 'builder_fee_missing');
  }
}

/**
 * Checks a signed request before it's passed on. wallet is the signed-in
 * account's EVM wallet. Returns what the request does:
 *   { type, opens, approves, payload }
 * opens: it can open or add to a position (an order that isn't reduce-only).
 * approves: it approves an agent or a builder fee.
 */
function check(body, { wallet, now = Date.now(), proposal = null, auto = false, hip3 = new Map() }) {
  const { action, nonce, signature } = body || {};
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') bad('action is missing');
  if (!Number.isSafeInteger(nonce)) bad('nonce must be the time in milliseconds');
  // Hyperliquid accepts nonces from two days back to one day ahead.
  if (nonce < now - 2 * DAY || nonce > now + DAY) bad('nonce is too far from the current time');
  if (!signature || !isHex(signature.r) || !isHex(signature.s) || ![27, 28].includes(signature.v)) bad('signature must be { r, s, v }');
  if (body.vaultAddress) bad('RektBull doesn\'t relay actions for vaults or subaccounts');
  const payload = { action, nonce, signature: { r: signature.r, s: signature.s, v: signature.v } };

  if (USER.includes(action.type)) {
    if (action.hyperliquidChain !== (hl.isMainnet() ? 'Mainnet' : 'Testnet')) bad(`this is signed for ${action.hyperliquidChain}, and RektBull is on Hyperliquid ${hl.network()}`);
    if (!isHex(action.signatureChainId) || action.nonce !== nonce) bad('the action\'s nonce and signatureChainId don\'t match the request');
    if (action.type === 'approveAgent') {
      only(action, ['type', 'hyperliquidChain', 'signatureChainId', 'agentAddress', 'agentName', 'nonce'], 'approveAgent');
      if (!isAddr(action.agentAddress)) bad('agentAddress must be an address');
      if (typeof action.agentName !== 'string' || action.agentName.length > 64) bad('agentName must be a short name');
      const until = / valid_until (\d+)$/.exec(action.agentName);
      if (until && Number(until[1]) > now + H.MAX_AGENT_DAYS * DAY) bad(`an agent can be approved for at most ${H.MAX_AGENT_DAYS} days`);
    } else if (action.type === 'sendAsset') {
      // Only the user's own USDC, between their own perp dexes, to themselves.
      only(action, ['type', 'hyperliquidChain', 'signatureChainId', 'destination', 'sourceDex', 'destinationDex', 'token', 'amount', 'fromSubAccount', 'nonce'], 'sendAsset');
      if (auto) bad('RektBull\'s trade service never moves money');
      if (!isAddr(action.destination) || action.destination.toLowerCase() !== String(wallet).toLowerCase()) {
        throw new RelayRefused('RektBull only relays moving your USDC between your own Hyperliquid margin accounts, to your own address. Transfers to anyone else are made on Hyperliquid itself.', 422, 'not_to_self');
      }
      const dexes = new Set(['', ...hip3.values()]);
      if (!dexes.has(action.sourceDex) || !dexes.has(action.destinationDex) || action.sourceDex === action.destinationDex) {
        throw new RelayRefused('RektBull only relays moving USDC between Hyperliquid\'s own perps and a HIP-3 dex it lists (never to or from spot).', 422, 'not_between_perp_dexes');
      }
      if (action.token !== require('./markets').USDC_SEND[hl.network()]) throw new RelayRefused('Only USDC moves between margin accounts.', 422, 'not_usdc');
      if (!isNum(action.amount)) bad('amount must be a positive number of USDC, as a string');
      if (action.fromSubAccount !== '') bad('RektBull doesn\'t relay actions for subaccounts');
    } else {
      only(action, ['type', 'hyperliquidChain', 'signatureChainId', 'maxFeeRate', 'builder', 'nonce'], 'approveBuilderFee');
      if (!isAddr(action.builder) || typeof action.maxFeeRate !== 'string' || !/^\d+(\.\d+)?%$/.test(action.maxFeeRate)) bad('approveBuilderFee needs a builder address and a maxFeeRate such as "0.01%"');
      const ours = builder();
      if (!ours) throw new RelayRefused('RektBull has no builder address set, so there is no fee to approve.', 422, 'no_builder');
      if (action.builder.toLowerCase() !== ours.b) throw new RelayRefused('RektBull only relays a fee approval for its own builder address.', 422, 'wrong_builder');
      // At most RektBull's rate (its proposal fee, when that's higher): never an approval for more. "0%" takes the approval away.
      if (Number(action.maxFeeRate.slice(0, -1)) * 1000 > maxApproval() + 1e-9) throw new RelayRefused(`RektBull's fee is ${H.feeRate(ours.f)}${maxApproval() > ours.f ? ` (up to ${H.feeRate(maxApproval())} on its proposals' orders and the trades it decides)` : ''}: it won't relay an approval for more (${action.maxFeeRate}).`, 422, 'fee_too_high');
    }
    let signer;
    try { signer = H.recoverUser(action, payload.signature); } catch { bad('the signature couldn\'t be read'); }
    if (signer !== String(wallet).toLowerCase()) throw new RelayRefused('This approval isn\'t signed by the wallet you\'re signed in with. Switch your wallet to that account and sign again.', 403, 'wrong_signer');
    return { type: action.type, opens: false, approves: action.type !== 'sendAsset', moves: action.type === 'sendAsset', payload };
  }

  if (!L1.includes(action.type)) {
    throw new RelayRefused(`RektBull only relays orders, cancels, leverage changes, the two approvals and moving your own USDC between your own margin accounts. It never relays "${action.type}": deposits, withdrawals and transfers are made on Hyperliquid itself, from your own wallet.`, 422, 'action_not_relayed');
  }
  if (body.expiresAfter !== undefined && body.expiresAfter !== null) {
    if (!Number.isSafeInteger(body.expiresAfter)) bad('expiresAfter must be a time in milliseconds');
    payload.expiresAfter = body.expiresAfter;
  }
  let opens = false;
  if (action.type === 'order') {
    only(action, ['type', 'orders', 'grouping', 'builder'], 'the order action');
    if (!Array.isArray(action.orders) || !action.orders.length || action.orders.length > MAX_ORDERS) bad(`orders must hold 1 to ${MAX_ORDERS} orders`);
    if (!['na', 'normalTpsl', 'positionTpsl'].includes(action.grouping)) bad('grouping must be na, normalTpsl or positionTpsl');
    action.orders.forEach((o, i) => checkOrder(o, i, hip3, auto));
    opens = action.orders.some(o => !o.r);
    checkBuilder(action, opens, proposal, auto);
  } else if (action.type === 'cancel') {
    only(action, ['type', 'cancels'], 'the cancel action');
    if (!Array.isArray(action.cancels) || !action.cancels.length || action.cancels.length > MAX_ORDERS || action.cancels.some(c => !Number.isInteger(c?.a) || !Number.isSafeInteger(c?.o))) bad('cancels must hold 1 to 20 { a, o } pairs');
    action.cancels.forEach((c, i) => checkAsset(c.a, `cancel ${i + 1}`, hip3, false)); // a cancel can only take an order away
  } else if (action.type === 'cancelByCloid') {
    only(action, ['type', 'cancels'], 'the cancel action');
    if (!Array.isArray(action.cancels) || !action.cancels.length || action.cancels.length > MAX_ORDERS || action.cancels.some(c => !Number.isInteger(c?.asset) || !isHex(c?.cloid, 16))) bad('cancels must hold 1 to 20 { asset, cloid } pairs');
    action.cancels.forEach((c, i) => checkAsset(c.asset, `cancel ${i + 1}`, hip3, false));
  } else if (action.type === 'updateLeverage') {
    only(action, ['type', 'asset', 'isCross', 'leverage'], 'updateLeverage');
    if (!Number.isInteger(action.asset) || typeof action.isCross !== 'boolean' || !Number.isInteger(action.leverage) || action.leverage < 1 || action.leverage > 100) bad('updateLeverage needs asset, isCross and a whole leverage from 1');
    checkAsset(action.asset, 'updateLeverage', hip3, auto);
  } else {
    only(action, ['type', 'asset', 'isBuy', 'ntli'], 'updateIsolatedMargin');
    if (!Number.isInteger(action.asset) || typeof action.isBuy !== 'boolean' || !Number.isSafeInteger(action.ntli)) bad('updateIsolatedMargin needs asset, isBuy and ntli');
    checkAsset(action.asset, 'updateIsolatedMargin', hip3, auto);
  }
  return { type: action.type, opens, approves: false, payload };
}

/** What Hyperliquid said, in a few words: each order's fill, resting id or refusal. */
function summarize(answer) {
  const statuses = answer?.response?.data?.statuses;
  if (!Array.isArray(statuses)) return null;
  return statuses.map(s => (s?.filled ? { filled: true, size: Number(s.filled.totalSz), avg_px: Number(s.filled.avgPx), oid: s.filled.oid }
    : s?.resting ? { resting: true, oid: s.resting.oid }
      : s?.error ? { error: String(s.error) } : { status: typeof s === 'string' ? s : JSON.stringify(s) }));
}

/**
 * Was this L1 action (an order) signed for `wallet`'s own Hyperliquid account: by the wallet itself, or by an agent it
 * approved (Hyperliquid's extraAgents)? An order signed by someone else's agent trades on their account, so its fee
 * isn't this wallet's to be credited (final review, FR-A4). False when it can't be told.
 */
async function signedFor(body, wallet) {
  const w = String(wallet || '').toLowerCase();
  let signer;
  try {
    signer = H.recoverL1(body.action, body.signature, { nonce: body.nonce, vaultAddress: null, expiresAfter: body.expiresAfter ?? null, mainnet: hl.isMainnet() });
  } catch { return false; }
  if (signer === w) return true;
  const agents = await hl.info({ type: 'extraAgents', user: w }); // read fresh: an agent approved a moment ago counts
  return (agents || []).some(a => String(a.address || '').toLowerCase() === signer);
}

/** Checks and sends. Throws RelayRefused with Hyperliquid's own reason when it refuses the whole request. */
async function send(body, ctx) {
  if (!env.hlEnabled) throw new RelayRefused('Perps trading is switched off on this server for now (HL_ENABLED).', 503, 'not_enabled');
  const checked = check(body, ctx);
  if (ctx.before) await ctx.before(checked);
  const answer = await hl.exchange(checked.payload);
  if (answer?.status !== 'ok') {
    const reason = typeof answer?.response === 'string' ? answer.response : 'no reason given';
    throw new RelayRefused(`Hyperliquid refused it: ${reason}`, 422, 'hyperliquid_refused');
  }
  return { ok: true, type: checked.type, results: summarize(answer), hyperliquid: answer, source: 'Hyperliquid\'s exchange API' };
}

module.exports = { autoBuilder, profitCloseBuilder, decidedRates, check, send, signedFor, summarize, builder, maxApproval, RelayRefused, L1, USER };
