/**
 * The signing service's rules for automatic trading on GMX (docs/GMX.md, "Automatic trading").
 *
 * The user's wallet adds a key RektBull made for that grant alone as a GMX subaccount (gmx/subaccount.js), and signs
 * terms for it (public/gmx-auto-core.js). GMX holds the key to its own subaccount rules: receiver the account, an
 * expiry, a most number of orders, collateral only through the account's Router approval, gas top-ups capped by the
 * user. Everything else is held here, on this service's own reads, never on the trade service's word: the terms, GMX's
 * price now, the market's liquidity, the account's position, the UI fee's onchain rate, and what it signed in 24 hours.
 *
 * The trade service asks for a transaction by what it should do; this service builds the transaction itself, so a field
 * it doesn't set can't be slipped in. What it signs, from the key, on Arbitrum, and nothing else:
 *   - an open: SubaccountRouter.multicall([sendWnt(OrderVault, fee), createOrder(account, a MarketIncrease)]) with the
 *     account as receiver and cancellation receiver, no callback, no swap, USDC collateral, RektBull's automatic UI fee
 *     receiver, under the terms (market, per trade, 24 hours, leverage, thin markets) and within the price band;
 *   - a close: the same with a MarketDecrease of at most the account's position (needs no terms: stopping is never
 *     blocked), within the band;
 *   - a stop-loss: a StopLossDecrease of at most the position, triggering only on its losing side, filling at most 3% past
 *     its trigger, cancelled by GMX once the position closes (needs no terms either: it only protects);
 *   - either only on the position the trade service sized it against: the same last increase (GMX's increasedAtTime), so
 *     never on one the user closed and opened again, or added to, since (the #260 review);
 *   - a cancel of one of the account's open automatic orders;
 *   - a sweep: the key's own ETH back to the account that signed its terms, and nowhere else.
 * Each with a capped execution fee, gas price and gas limit, at the key's next nonce (read here); an open only while GMX's
 * own expiry for the key ends with the terms. (A sweep may also go at the key's last mined nonce, replacing whatever is
 * still waiting there: so a grant's end never waits behind an open stuck unmined.)
 *
 * It sends each transaction itself, at once, and keeps it: the trade service gets only its hash, so it never holds a
 * signed open to send later (second audit, SG2-6). Sending again is asked of this service (rebroadcast), which sends an
 * open again only under the terms it was signed for, while they're in force, within OPEN_PUSH_MS of signing. When newer
 * terms arrive, an open still not mined is replaced at its nonce by a transfer of nothing to the account (the key's gas is
 * the user's own ETH), so it can't land under terms the user has since changed.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const rpc = require('../providers/rpc');
const C = require('../gmx/constants');
const S = require('../gmx/subaccount');
const chain = require('../gmx/chain');
const markets = require('../gmx/markets');
const keystore = require('./keystore');
const gmxTerms = require('./gmxTerms');
const ledger = require('./ledger');

const ADDR = /^0x[0-9a-f]{40}$/;
const KEY32 = /^0x[0-9a-f]{64}$/;
const INTENT = /^[A-Za-z0-9:_-]{1,100}$/; // the trade service's id for what's asked (gmx:<intent id>)
const ZERO = ethers.ZeroAddress;
const ZERO32 = ethers.ZeroHash;
const BPS = 10000n;
const SIZE_SLACK = 1.01;
const MAX_PRICE_AGE_MS = 2 * 60 * 1000;
const STOP_SLIP = 300n; // a stop-loss fills at most 3% past its trigger, in basis points
const OPEN_PUSH_MS = 10 * 60 * 1000; // an open is sent again only this long after it was signed
// A request is signed only this long after the trade service claimed it (its requested_at, the database's own clock):
// the trade service gives an unanswered claim back only well after that, so a request still working then can't sign.
const LIMITS = { signWithinMs: 60 * 1000, sendWithinMs: 2 * 60 * 1000 };
const SIGN_WITHIN_MS = LIMITS.signWithinMs;
// And sent only this long after its claim: a commit held up past it (then landing, unseen by the trade service's lookup
// meanwhile) is kept but never sent by this request, so it can't reach the chain after the claim was given back.
/** Whether it's over ms since a claim, by the database's clock (the one the trade service's claim time is on). */
async function lateFor(at, ms, c = null) {
  const { rows: [t] } = await (c || ledger).query(`SELECT clock_timestamp() > $1::timestamptz + ($2 || ' milliseconds')::interval AS late`, [new Date(at).toISOString(), String(ms)]);
  return t.late;
}
const logger = require('../config/logger');
const usd30 = v => C.toNumber(v, 30);

class SignRefused extends Error {
  constructor(message, status = 422, code = 'signer_refused', checks = []) { super(message); this.status = status; this.code = code; this.checks = checks; }
}
const no = (m, code = 'signer_refused', status = 422, checks = []) => { throw new SignRefused(m, status, code, checks); };

const big = (v, what) => {
  if (!/^\d{1,78}$/.test(String(v ?? ''))) no(`${what} must be a whole number, as a string.`, 'bad_request', 400);
  return BigInt(v);
};
/** Dollars (a decimal string or number) in GMX's 30 decimals, cut, never rounded up. */
function usdUnits(v, what) {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) no(`${what} must be a positive number of dollars.`, 'bad_request', 400);
  const [whole, frac = ''] = s.split('.');
  const out = BigInt(whole + frac.slice(0, 30).padEnd(30, '0'));
  if (out <= 0n) no(`${what} must be more than zero.`, 'bad_request', 400);
  return out;
}

/** The gas fields, within this service's caps. */
function gas(req) {
  const g = req.gas || {};
  const nonce = Number(g.nonce);
  if (!Number.isSafeInteger(nonce) || nonce < 0) no('gas.nonce must be the key\'s next nonce.', 'bad_request', 400);
  const maxFee = big(g.max_fee_per_gas, 'gas.max_fee_per_gas');
  const tip = big(g.max_priority_fee_per_gas, 'gas.max_priority_fee_per_gas');
  const limit = Number(g.gas_limit);
  if (maxFee > env.gmxAutoMaxGasPriceWei) no(`A gas price of ${maxFee} wei is over this service's ${env.gmxAutoMaxGasPriceWei}.`, 'over_gas_price');
  if (tip > maxFee) no('The priority fee can\'t be over the gas price.', 'bad_request', 400);
  if (!Number.isSafeInteger(limit) || limit < 21000 || limit > env.gmxAutoMaxGasLimit) no(`gas.gas_limit must be 21,000 to ${env.gmxAutoMaxGasLimit}.`, 'over_gas_limit');
  return { nonce, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, gasLimit: BigInt(limit) };
}

/**
 * The UI fee receiver for automatic orders. It must not be the manual one: it's how an order is told to be automatic
 * (a cancel is signed only for one naming it), so the user's own orders, wallet-signed with the manual receiver, are
 * never the key's to cancel (#265 review).
 */
function autoReceiver() {
  const receiver = env.gmxAutoUiFeeReceiver;
  if (!receiver) no('No UI fee receiver is set for automatic GMX orders (GMX_AUTO_UI_FEE_RECEIVER), so nothing is signed.', 'not_enabled', 503);
  if (receiver === env.gmxUiFeeReceiver) no('GMX_AUTO_UI_FEE_RECEIVER is the same as GMX_UI_FEE_RECEIVER, so automatic orders can\'t be told from the user\'s own: nothing is signed.', 'not_enabled', 503);
  return receiver;
}

/** The UI fee receiver for automatic orders and its onchain rate, refused when over GMX_AUTO_UI_FEE_TENTHS_BPS. */
async function uiFee(market) {
  const receiver = autoReceiver();
  const s = await chain.settings({ market, uiFeeReceiver: receiver });
  const cap = BigInt(env.gmxAutoUiFeeTenthsBps) * 10n ** 25n;
  if (s.UI_FEE_FACTOR > cap) no(`RektBull's automatic-order fee is set higher onchain (${(usd30(s.UI_FEE_FACTOR) * 100).toFixed(4)}%) than this service allows (${(usd30(cap) * 100).toFixed(4)}%), so nothing was signed.`, 'fee_too_high', 503);
  return { receiver, factor: s.UI_FEE_FACTOR, settings: s };
}

/** The market, read now on this service's own call, with a fresh price. */
async function marketNow(address) {
  const a = String(address || '').toLowerCase();
  if (!ADDR.test(a)) no('market must be a GMX market address.', 'bad_request', 400);
  const m = await markets.market(a, { fresh: true });
  if (!m) no('That isn\'t a GMX market RektBull trades (listed, with USDC as its collateral).', 'unknown_market');
  if (m.min_price === null || m.max_price === null || m.max_price <= 0n) no(`GMX's API gave no price for ${m.symbol} just now.`, 'no_price', 503);
  if (!m.price_at || Date.now() - m.price_at > MAX_PRICE_AGE_MS) no(`GMX's price for ${m.symbol} is over two minutes old.`, 'stale_price', 503);
  return m;
}

/** A market order's acceptable price must be within the band of GMX's price: buying pays at most max*(1+band). */
function checkBand(m, acceptablePrice, buying) {
  const band = BigInt(env.gmxAutoPriceBandBps);
  const ok = buying ? acceptablePrice <= (m.max_price * (BPS + band)) / BPS : acceptablePrice >= (m.min_price * (BPS - band)) / BPS;
  if (!ok) no(`The order's acceptable price is over ${Number(band) / 100}% from GMX's price for ${m.symbol}.`, 'outside_band');
  if (acceptablePrice <= 0n) no('The acceptable price must be more than zero.', 'bad_request', 400);
}

function feeFor(req) {
  const fee = big(req.execution_fee, 'execution_fee');
  if (fee <= 0n) no('An order carries an execution fee for GMX\'s keepers.', 'bad_request', 400);
  if (fee > env.gmxAutoMaxExecutionFeeWei) no(`An execution fee of ${fee} wei is over this service's ${env.gmxAutoMaxExecutionFeeWei}.`, 'over_execution_fee');
  return fee;
}

/** The order's parameters, as SubaccountRouter.createOrder takes them: only these fields, set here. */
function orderParams({ account, receiverFee, market, increase, isLong, sizeUsd, collateral, acceptablePrice, fee, trigger = 0n }) {
  const type = increase ? C.ORDER_TYPE.MarketIncrease : trigger > 0n ? C.ORDER_TYPE.StopLossDecrease : C.ORDER_TYPE.MarketDecrease;
  return {
    addresses: {
      receiver: account, cancellationReceiver: account, callbackContract: ZERO, uiFeeReceiver: receiverFee,
      market, initialCollateralToken: C.ADDRESSES.usdc, swapPath: [],
    },
    numbers: {
      sizeDeltaUsd: sizeUsd, initialCollateralDeltaAmount: increase ? collateral : 0n, triggerPrice: trigger, acceptablePrice,
      executionFee: fee, callbackGasLimit: 0n, minOutputAmount: 0n, validFromTime: 0n,
    },
    orderType: type,
    decreasePositionSwapType: increase ? C.SWAP_TYPE.NoSwap : C.SWAP_TYPE.SwapPnlTokenToCollateralToken,
    // A stop-loss is cancelled by GMX itself once the position is closed, so it can never close a later one.
    isLong, shouldUnwrapNativeToken: false, autoCancel: type === C.ORDER_TYPE.StopLossDecrease, referralCode: ZERO32, dataList: [],
  };
}

const orderCall = (account, params, fee) => S.ROUTER.encodeFunctionData('multicall', [[
  S.ROUTER.encodeFunctionData('sendWnt', [C.ADDRESSES.orderVault, fee]),
  S.ROUTER.encodeFunctionData('createOrder', [account, params]),
]]);

/**
 * Checks a request and signs its transaction with the grant's key. req: { kind: 'open'|'close'|'cancel'|'sweep',
 * account, subaccount, key_id, terms_issued_at, gas: { nonce, max_fee_per_gas, max_priority_fee_per_gas, gas_limit },
 * and for an open { market, is_long, size_usd, collateral_usdc (6 decimals, whole), acceptable_price, execution_fee },
 * a close { market, is_long, size_usd, acceptable_price, execution_fee }, a cancel { order_key, order_tx }, a sweep { value } }.
 * Returns { tx_hash, sent, checks }: the transaction is sent from here (never handed back), and kept here to send again.
 */
async function sign(req, { now = Date.now() } = {}) {
  if (!env.gmxAutoEnabled) no('Automatic trading on GMX isn\'t switched on (GMX_AUTO_ENABLED).', 'not_enabled', 503);
  const account = String(req?.account || '').toLowerCase();
  const subaccount = String(req?.subaccount || '').toLowerCase();
  if (!ADDR.test(account) || !ADDR.test(subaccount)) no('account and subaccount must be addresses.', 'bad_request', 400);
  if (account === subaccount) no('A key can\'t be its own account.', 'bad_request', 400);
  const kind = req.kind;
  if (!['open', 'close', 'stop', 'cancel', 'sweep'].includes(kind)) no(`Automatic GMX trading signs opens, closes, stop-losses, cancels and sweeps only, never "${kind}".`, 'action_not_signed');
  const g = gas(req);
  // One transaction per intent: asked again for one it signed (its answer lost on the way back), it answers with that
  // transaction, sent again only as rebroadcast would, never a second one at the next nonce.
  const intent = kind === 'sweep' ? null : String(req.intent ?? '');
  if (kind !== 'sweep' && !INTENT.test(intent)) no('An order, stop-loss or cancel names the trade service\'s intent it\'s for (intent).', 'bad_request', 400);
  const requestedAt = kind === 'sweep' ? null : Date.parse(req.requested_at);
  if (kind !== 'sweep' && !Number.isFinite(requestedAt)) no('An order, stop-loss or cancel names when the trade service claimed it (requested_at).', 'bad_request', 400);
  if (intent) {
    const had = await signedFor(subaccount, intent);
    if (had) return again(had, { account, kind, now, requestedAt });
  }

  // The terms bind the key to the account: signed by that account's own wallet, naming this key. Every kind needs them
  // stored (a sweep goes only to the account they name); only opens need them in force.
  const stored = await ledger.gmxTerms(subaccount);
  if (!stored) no('No terms signed by the account are stored for this key.', 'no_terms', 409);
  if (stored.account !== account) no('The terms stored for this key are another account\'s.', 'wrong_account', 409);
  const v = gmxTerms.verify({ terms: stored.terms, chain_id: Number(stored.chain_id), signature: stored.signature }, { account, subaccount, now: Math.min(now, Number(stored.terms.validUntil)) });
  const inForce = v.terms.validUntil > now;

  const checks = [];
  let gmxExpiry = null;
  if (kind !== 'sweep') {
    const st = await S.status(account, subaccount).catch(err => no(`GMX's record of this key couldn't be read (${err.message}), so nothing was signed.`, 'gmx_unreadable', 503));
    const why = S.whyNot(st, { nowS: Math.floor(now / 1000) });
    if (why) no(`Not signed: ${why}.`, 'subaccount_not_approved', 409);
    gmxExpiry = st.expires_at;
    checks.push({ check: 'subaccount', ok: true, source: 'GMX DataStore (SubaccountUtils)', count: st.count, max_count: st.max_count, expires_at: st.expires_at });
  }

  let to; let data = '0x'; let value = 0n; let open = null;
  if (kind === 'open' || kind === 'close' || kind === 'stop') {
    const o = req[kind] || {};
    const m = await marketNow(o.market);
    const isLong = o.is_long === true;
    if (o.is_long !== true && o.is_long !== false) no('is_long must be true or false.', 'bad_request', 400);
    const sizeUsd = usdUnits(o.size_usd, 'size_usd');
    const acceptablePrice = big(o.acceptable_price, 'acceptable_price');
    const fee = feeFor(o);
    const buying = kind === 'open' ? isLong : !isLong;
    let trigger = 0n;
    if (kind === 'stop') {
      // A stop-loss: it triggers only on the losing side of GMX's price now, and then fills no worse than STOP_SLIP of
      // its trigger. Protective, so it needs no terms in force, as a close doesn't.
      trigger = big(o.trigger_price, 'trigger_price');
      // Zero would be read by GMX as no trigger at all (a long's "below the price" holds for it): only a real price.
      if (trigger <= 0n) no('A stop-loss needs a trigger price above zero.', 'bad_trigger');
      if (isLong ? trigger >= m.min_price : trigger <= m.max_price) no(`A ${isLong ? 'long' : 'short'}'s stop-loss must be ${isLong ? 'below' : 'above'} GMX's price now.`, 'bad_trigger');
      const ok = isLong ? acceptablePrice <= trigger && acceptablePrice >= (trigger * (BPS - STOP_SLIP)) / BPS
        : acceptablePrice >= trigger && acceptablePrice <= (trigger * (BPS + STOP_SLIP)) / BPS;
      if (!ok) no(`A stop-loss's acceptable price must be at most ${Number(STOP_SLIP) / 100}% past its trigger.`, 'outside_band');
    } else {
      checkBand(m, acceptablePrice, buying);
    }
    const fees = await uiFee(m.market);
    let collateral = 0n;
    if (kind === 'open') {
      if (!inForce) no('The terms this user signed for automatic GMX trading have ended. Nothing new is opened until they sign again.', 'terms_ended', 409);
      if (Number(req.terms_issued_at) !== v.terms.issuedAt) no(TERMS_NOT_CURRENT, 'terms_not_current', 409);
      // GMX's own expiry for the key ends no later than the terms (with an hour's leeway), so what the terms allow can't
      // outlive them onchain.
      if (gmxExpiry * 1000 > v.terms.validUntil + 3600000) no('GMX lets this key trade for longer than the user\'s terms: approve it on GMX until the terms end.', 'expiry_past_terms', 409);
      if (v.markets && !v.markets.includes(m.market)) no(`The user's terms don't cover ${m.symbol} (${m.market}).`, 'market_not_allowed');
      const liquidity = isLong ? m.liquidity_long_usd : m.liquidity_short_usd;
      const thin = !(liquidity >= env.gmxAutoMinLiquidityUsd);
      checks.push({ check: 'liquidity', ok: !thin || v.thin, source: 'GMX API (markets info)', available_usd: liquidity, min_usd: env.gmxAutoMinLiquidityUsd });
      if (thin && !v.thin) no(`Not opened in ${m.symbol}: under $${env.gmxAutoMinLiquidityUsd.toLocaleString('en-US')} is available on that side, and the user didn't choose thin markets.`, 'needs_opt_in', 422, checks);
      collateral = big(o.collateral_usdc, 'collateral_usdc');
      if (collateral <= 0n) no('An open needs USDC collateral.', 'bad_request', 400);
      const sizeDollars = usd30(sizeUsd);
      const collateralDollars = Number(collateral) / 10 ** C.USDC_DECIMALS;
      if (sizeDollars > v.terms.maxTradeUsd * SIZE_SLACK) no(`$${Math.round(sizeDollars)} is over the user's per-trade amount of $${v.terms.maxTradeUsd}.`, 'over_trade_limit');
      const cap = Math.min(v.terms.maxLeverage, env.gmxAutoMaxLeverage);
      if (sizeDollars > collateralDollars * cap * SIZE_SLACK) no(`${(sizeDollars / collateralDollars).toFixed(2)}x is over ${cap}x (the user's cap and this service's).`, 'over_leverage');
      open = { market: m.market, size: sizeDollars };
    } else {
      // Only what the account holds in that market, on that side, with USDC collateral: a close (or stop) never opens.
      const pos = (await chain.positions(account).catch(err => no(`The account's GMX positions couldn't be read (${err.message}).`, 'gmx_unreadable', 503)))
        .find(p => p.market === m.market && p.is_long === isLong && p.collateral_token === C.ADDRESSES.usdc);
      if (!pos || pos.size_usd <= 0n) no(`The account holds no ${isLong ? 'long' : 'short'} in ${m.symbol} with USDC collateral to close.`, 'no_position', 409);
      if (sizeUsd > pos.size_usd) no('A close can\'t be bigger than the position.', 'over_position');
      // Only the position the trade service sized it against (the #260 review): one closed and opened again since, or
      // added to, has a later increase, so a close or stop-loss sized for a copy never lands on a position opened after
      // (GMX cancels a stop-loss when its position closes, but not one created after). Refused here; the trade service
      // sizes it again on a new read.
      const sizedAt = Number(o.position_increased_at);
      if (!(Number.isSafeInteger(sizedAt) && sizedAt > 0)) no(`${kind}.position_increased_at must be the position's last increase (GMX's increasedAtTime) it was sized against.`, 'bad_request', 400);
      if (pos.increased_at !== sizedAt) no(`The position changed since this ${kind === 'stop' ? 'stop-loss' : 'close'} was sized (last increased at ${pos.increased_at}, not ${sizedAt}): it's sized again on a new read.`, 'position_changed', 409);
      checks.push({ check: 'position', ok: true, source: 'GMX Reader (getAccountPositions)', increased_at: pos.increased_at, size_usd: String(pos.size_usd) });
    }
    const params = orderParams({ account, receiverFee: fees.receiver, market: m.market, increase: kind === 'open', isLong, sizeUsd, collateral, acceptablePrice, fee, trigger });
    to = S.SUBACCOUNT_ROUTER; data = orderCall(account, params, fee); value = fee;
    checks.push({ check: 'price', ok: true, source: 'GMX API (tickers)', band_bps: env.gmxAutoPriceBandBps, min_price: String(m.min_price), max_price: String(m.max_price) });
    checks.push({ check: 'ui_fee', ok: true, source: 'GMX DataStore (UI_FEE_FACTOR)', receiver: fees.receiver, rate_pct: usd30(fees.factor) * 100 });
  } else if (kind === 'cancel') {
    const key = String(req.cancel?.order_key || '').toLowerCase();
    if (!KEY32.test(key)) no('cancel.order_key must be a GMX order key.', 'bad_request', 400);
    const created = String(req.cancel?.order_tx || '').toLowerCase();
    if (!KEY32.test(created)) no('cancel.order_tx must be the transaction that created the order.', 'bad_request', 400);
    // Only an order a stop-loss this service signed for this account created (with any of its keys for it: a grant
    // replaced since cancels its predecessor's), as that transaction's receipt, or its block's logs, show (#265 review
    // 5): GMX lets whoever places an order name its UI fee receiver, so the user could place one of their own naming the
    // automatic one, and the receiver alone can't tell the two apart.
    const { rows: [own] } = await ledger.query(
      `SELECT 1 FROM signer.gmx_signatures WHERE account = $1 AND kind = 'stop' AND (tx_hash = $2 OR sent_hash = $2) LIMIT 1`, [account, created]);
    if (!own) no('This service signed no stop-loss for this account in that transaction, so the order isn\'t one it may cancel.', 'no_order', 409);
    const made = await chain.createdIn(account, key, created).catch(err => no(`The transaction that created the order couldn't be read (${err.message}).`, 'gmx_unreadable', 503));
    if (made === null) no('The transaction that created the order isn\'t seen mined yet: asked again later.', 'gmx_unreadable', 503);
    if (!made) no('That transaction didn\'t create this order (GMX logged no such order in it).', 'no_order', 409);
    const ords = await chain.orders(account, { key }).catch(err => no(`The account's GMX orders couldn't be read (${err.message}).`, 'gmx_unreadable', 503));
    const ord = ords.find(x => String(x.key).toLowerCase() === key);
    // That stop-loss, still open: its creation above is what makes it automatic, not the receiver it names (one placed
    // before a change of GMX_AUTO_UI_FEE_RECEIVER, or while receivers are being set right, is still cancelled) (#265
    // review 7). The user's own orders are never one of this service's stop-losses, so never cancelled by the key.
    if (!ord || ord.order_type !== C.ORDER_TYPE.StopLossDecrease) no('The account has no open automatic stop-loss with that key.', 'no_order', 409);
    to = S.SUBACCOUNT_ROUTER; data = S.ROUTER.encodeFunctionData('cancelOrder', [key]);
  } else {
    value = big(req.sweep?.value, 'sweep.value');
    if (value <= 0n) no('A sweep sends something.', 'bad_request', 400);
    const balance = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getBalance', [subaccount, 'latest']));
    if (value + g.gasLimit * g.maxFeePerGas > balance) no('A sweep can send only what the key holds, less its gas.', 'over_balance');
    if (data !== '0x') no('A sweep is a plain transfer.', 'bad_request', 400);
    to = account; // only the account that signed the key's terms
  }

  // Only at the key's next nonce, read here: a signature can't be kept back to send later behind newer ones. A sweep may
  // also take the last mined nonce, replacing what's waiting there (a stuck open), so it never waits behind it.
  const next = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [subaccount, 'pending'])));
  const mined = kind === 'sweep' && g.nonce !== next ? Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [subaccount, 'latest']))) : null;
  if (g.nonce !== next && g.nonce !== mined) no(`The key's next nonce is ${next}, not ${g.nonce}.`, 'wrong_nonce', 409);
  const tx = { type: 2, chainId: C.CHAIN_ID, to: ethers.getAddress(to), data, value, ...g };
  const unsigned = ethers.Transaction.from(tx);
  const digest = unsigned.unsignedHash;
  const row = await keystore.live(req.key_id, subaccount, 'gmx').catch(err => no(err.message, err.code || 'agent_key', err.status || 503));
  const signNow = async c => {
    const id = await ledger.logGmxSignature(c, { subaccount, account, txHash: digest, kind, tx, checks, termsIssuedAt: v.terms.issuedAt, intent });
    await require('../trade/signers').logSignature(subaccount, digest, `gmx:${String(req.purpose || kind).slice(0, 80)}:${kind}`);
    const wallet = await keystore.open(row, c).catch(err => no(err.message, err.code || 'agent_key', err.status || 503));
    const signed = await wallet.signTransaction(tx);
    // Kept (and so sent) only within SIGN_WITHIN_MS of its claim, by the database's clock, just before it's kept: later,
    // the trade service may have given the claim back, and the intent may be another key's to sign (#260 review).
    if (requestedAt !== null) {
      if (await lateFor(requestedAt, LIMITS.signWithinMs, c)) no(`This request was claimed over ${LIMITS.signWithinMs / 1000} seconds ago, so it isn't signed: the trade service may have given it to another key since.`, 'request_expired', 409);
    }
    await ledger.keptGmxSigned(c, id, signed, ethers.keccak256(signed));
    return signed;
  };
  let raw;
  try {
    const out = await signOnce(open, signNow, { account, subaccount, v, g, digest, intent });
    if (out.had) return again(out.had, { account, kind, now, requestedAt });
    raw = out.raw;
  } catch (err) {
    // The same intent signed at the same moment by another request: its transaction is the answer.
    if (err.code !== '23505') throw err;
    const had = intent ? await signedFor(subaccount, intent) : null;
    if (had) return again(had, { account, kind, now, requestedAt });
    // The very same open (the same bytes, at the same nonce) signed already for another intent, as when the node didn't
    // take the first and an identical one is asked for: refused, not signed or counted twice.
    if (err.constraint === 'gmx_opens_pkey') no('This exact open was signed already, for another request: the same transaction isn\'t signed twice.', 'already_signed', 409);
    throw err;
  }
  // Sent from here, once it's recorded: never handed back to be sent later. Not if its commit was held up past
  // sendWithinMs of its claim: kept (asked again for this intent, it's this transaction), but not sent by this request.
  if (requestedAt !== null && await lateFor(requestedAt, LIMITS.sendWithinMs)) return { tx_hash: ethers.keccak256(raw), sent: false, checks };
  const sent = await broadcast(raw);
  return { tx_hash: ethers.keccak256(raw), sent, checks };
}

/**
 * Signs, in one transaction with its log row (an open also under the account's lock, within its 24-hour limit):
 * { raw }, or { had } when its intent was signed meanwhile. An open's intent is looked up again under the lock, before
 * its terms and its 24-hour limit: a retry that waited there while the first request signed it (that request's answer
 * lost, not its work) gets that transaction, never refused for the open it would be counting twice (#255 review).
 */
async function signOnce(open, signNow, { account, subaccount, v, g, digest, intent }) {
  if (open) {
    return ledger.withAccount(`gmx:${account}`, async c => {
      if (intent) {
        const { rows: [had] } = await c.query('SELECT * FROM signer.gmx_signatures WHERE subaccount = $1 AND intent = $2 AND raw IS NOT NULL', [subaccount, intent]);
        if (had) return { had };
      }
      // This exact transaction (the same nonce and order) signed already, for another intent or none: it's that open,
      // so it's neither signed nor counted against the 24-hour limit again (a property test's case, seed 1727925097).
      const { rows: [same] } = await c.query('SELECT 1 FROM signer.gmx_opens WHERE tx_hash = $1', [digest]);
      if (same) no('This exact open was signed already, for another request: it isn\'t signed or counted twice.', 'already_signed', 409);
      if (!await ledger.gmxTermsStill(c, subaccount, v.terms.issuedAt)) no(`${TERMS_NOT_CURRENT} Newer terms arrived while this was checked.`, 'terms_not_current', 409);
      const used = await ledger.gmxUsedToday(c, account);
      if (used + open.size > v.terms.maxDayUsd * SIZE_SLACK) no(`It would make $${Math.round(used + open.size)} in 24 hours, over the user's $${v.terms.maxDayUsd} a day.`, 'over_day_limit');
      await c.query('INSERT INTO signer.gmx_opens (tx_hash, account, subaccount, market, size_usd, nonce) VALUES ($1, $2, $3, $4, $5, $6)',
        [digest, account, subaccount, open.market, Math.round(open.size * 100) / 100, g.nonce]);
      return { raw: await signNow(c) };
    });
  }
  // Other kinds take no lock: the same intent signed at the same moment meets the unique index (23505, above).
  return { raw: await ledger.tx(signNow) };
}

/** What this service signed for an intent of this key, or null. */
async function signedFor(subaccount, intent) {
  const { rows: [r] } = await ledger.query('SELECT * FROM signer.gmx_signatures WHERE subaccount = $1 AND intent = $2 AND raw IS NOT NULL', [subaccount, intent]);
  return r || null;
}

/** The answer for an intent signed already: its transaction (sent again only as rebroadcast would), never a new one. */
async function again(r, { account, kind, now, requestedAt = null }) {
  if (r.account !== account || r.kind !== kind) no('This intent was signed for another order.', 'intent_reused', 409);
  // Not sent by a request itself held up past sendWithinMs of its claim (as one waiting on the account's lock while
  // the first signature's commit stalled): the trade service may have given that claim up since (#260 review).
  const late = requestedAt !== null && await lateFor(requestedAt, LIMITS.sendWithinMs);
  const sent = !late && (r.kind !== 'open' || await openStillPushed(r, now)) ? await broadcast(r.raw) : false;
  return { tx_hash: r.sent_hash, sent, checks: [...(r.checks || []), { check: 'intent', ok: true, source: 'the signing service\'s record of what it signed', signed_before: true }] };
}

/** An open is sent again only within OPEN_PUSH_MS of signing, under the terms it was signed for, while they're in force. */
async function openStillPushed(r, now) {
  const t = await ledger.gmxTerms(r.subaccount);
  return now - new Date(r.signed_at).getTime() <= OPEN_PUSH_MS && Boolean(t) && Number(t.issued_at) === Number(r.terms_issued_at) && Number(t.terms.validUntil) > now;
}

/** What this service signed for an intent of this key: { tx_hash, kind }, or 404 when it signed nothing for it. */
async function signedIntent(req) {
  const subaccount = String(req?.subaccount || '').toLowerCase();
  const intent = String(req?.intent ?? '');
  if (!ADDR.test(subaccount) || !INTENT.test(intent)) no('subaccount and intent are needed.', 'bad_request', 400);
  const r = await signedFor(subaccount, intent);
  if (!r) no('This service signed nothing for that intent.', 'unknown_intent', 404);
  return { tx_hash: r.sent_hash, kind: r.kind };
}

/** Sends a signed transaction; true when the chain took it (or already has it, or its nonce is already used). */
async function broadcast(raw) {
  try {
    await rpc.evmRpc(C.CHAIN, 'eth_sendRawTransaction', [raw]);
    return true;
  } catch (err) {
    if (/already known|known transaction|nonce too low/i.test(String(err.message))) return true;
    logger.warn('signer gmx: a signed transaction wasn\'t taken yet; the trade service asks for it again', { error: err.message });
    return false;
  }
}

/**
 * Sends again, as signed, a transaction this service signed for this key (by its hash): a close, stop, cancel or sweep
 * always; an open only within OPEN_PUSH_MS of signing, under the terms it was signed for, while they're in force.
 */
async function rebroadcast(req, { now = Date.now() } = {}) {
  const subaccount = String(req?.subaccount || '').toLowerCase();
  const hash = String(req?.tx_hash || '').toLowerCase();
  if (!ADDR.test(subaccount) || !KEY32.test(hash)) no('subaccount and tx_hash are needed.', 'bad_request', 400);
  const { rows: [r] } = await ledger.query('SELECT * FROM signer.gmx_signatures WHERE subaccount = $1 AND sent_hash = $2 ORDER BY id LIMIT 1', [subaccount, hash]);
  if (!r?.raw) no('This service signed no such transaction for this key.', 'unknown_tx', 404);
  if (r.kind === 'open' && !await openStillPushed(r, now)) {
    no('An open is sent again only for a few minutes after it\'s signed, under the terms it was signed for: this one is left to land or be replaced.', 'stale_open', 409);
  }
  return { sent: await broadcast(r.raw) };
}

/**
 * Replaces, at its nonce, each open this key signed under terms older than `issuedAt` that isn't mined yet: a transfer of
 * nothing to the account, at a higher fee (the key's own ETH, which is the user's). Best effort: one that can't be
 * replaced (no ETH for its gas, a fee already at this service's cap) is logged, and is never sent again from here.
 */
async function replaceStale(subaccount, account, issuedAt) {
  const { rows } = await ledger.query(
    `SELECT * FROM signer.gmx_signatures WHERE subaccount = $1 AND kind = 'open' AND raw IS NOT NULL AND terms_issued_at < $2
       AND signed_at > now() - interval '2 days' ORDER BY nonce`, [subaccount, issuedAt]);
  if (!rows.length) return [];
  const mined = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [subaccount, 'latest'])));
  const out = [];
  const seen = new Set();
  for (const r of rows.filter(x => Number(x.nonce) >= mined && !seen.has(Number(x.nonce)) && seen.add(Number(x.nonce)))) {
    try {
      const was = r.tx;
      // A replacement must raise both fees (by 10% at least, as nodes require).
      const maxFee = (BigInt(was.maxFeePerGas) * 12n) / 10n + 1n;
      const tip = (BigInt(was.maxPriorityFeePerGas) * 12n) / 10n + 1n;
      if (maxFee > env.gmxAutoMaxGasPriceWei) throw new Error('its fee is already at this service\'s cap');
      const est = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_estimateGas', [{ from: subaccount, to: account, value: '0x0' }]));
      const gasLimit = (est * 13n) / 10n;
      if (gasLimit > BigInt(env.gmxAutoMaxGasLimit)) throw new Error('a transfer would need more gas than this service allows');
      const balance = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getBalance', [subaccount, 'latest']));
      if (gasLimit * maxFee > balance) throw new Error('the key has too little ETH for the replacement\'s gas');
      const tx = { type: 2, chainId: C.CHAIN_ID, to: ethers.getAddress(account), data: '0x', value: 0n, nonce: Number(r.nonce), maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, gasLimit };
      const digest = ethers.Transaction.from(tx).unsignedHash;
      const { rows: [k] } = await ledger.query(`SELECT * FROM signer.agent_keys WHERE venue = 'gmx' AND address = $1 AND shredded_at IS NULL`, [subaccount]);
      if (!k) throw new Error('the key is no longer held');
      const raw = await ledger.tx(async c => {
        const id = await ledger.logGmxSignature(c, { subaccount, account, txHash: digest, kind: 'replace', tx, checks: [{ check: 'replaces', ok: true, source: 'the signing service\'s record of what it signed', open: r.sent_hash }], termsIssuedAt: Number(issuedAt) });
        await require('../trade/signers').logSignature(subaccount, digest, 'gmx:replace:replace');
        const wallet = await keystore.open(k, c);
        const signed = await wallet.signTransaction(tx);
        await ledger.keptGmxSigned(c, id, signed, ethers.keccak256(signed));
        return signed;
      });
      out.push({ replaced: r.sent_hash, nonce: Number(r.nonce), tx_hash: ethers.keccak256(raw), sent: await broadcast(raw) });
    } catch (err) {
      logger.error('signer gmx: an unmined open signed under older terms couldn\'t be replaced', { subaccount, nonce: Number(r.nonce), error: err.message });
      out.push({ replaced: r.sent_hash, nonce: Number(r.nonce), error: err.message });
    }
  }
  return out;
}

const TERMS_NOT_CURRENT = 'The terms the trade service holds for this grant aren\'t the ones the user last sent here: nothing new is opened until they agree (the user signs them again on the GMX page).';

/** Stores terms the user signed: refused unless signed by the account's own wallet, just now, naming a key GMX lists. */
async function receiveTerms(body, { now = Date.now() } = {}) {
  const account = String(body?.terms?.account || '').toLowerCase();
  if (!ADDR.test(account)) no('The terms name no account.', 'bad_request', 400);
  const v = gmxTerms.verify(body, { account, now, fresh: true });
  const subaccount = v.terms.subaccount.toLowerCase();
  if (subaccount === account) no('A key can\'t be its own account.', 'bad_request', 400);
  // Only for a key this service made and still holds for GMX: terms naming any other address are of no use to anyone.
  const { rows: [key] } = await ledger.query(`SELECT 1 FROM signer.agent_keys WHERE venue = 'gmx' AND address = $1 AND shredded_at IS NULL`, [subaccount]);
  if (!key) no('These terms name a key the signing service doesn\'t hold for GMX.', 'unknown_key', 422);
  const r = await ledger.storeGmxTerms({ subaccount, account, terms: v.terms, chainId: v.chainId, signature: v.signature });
  if (!r.stored && Number(r.current?.issued_at) !== v.terms.issuedAt) no('Newer terms are already in place for this key, or it is another account\'s.', 'older_terms', 409);
  // An open signed under the terms these replace, still not mined, is replaced at its nonce where the key's ETH can pay (SG2-6).
  const replaced = await replaceStale(subaccount, account, v.terms.issuedAt).catch(err => {
    logger.error('signer gmx: unmined opens under older terms couldn\'t be read', { subaccount, error: err.message });
    return [{ error: err.message }];
  });
  return { stored: true, terms: gmxTerms.present(v.terms), ...(replaced.length ? { replaced } : {}) };
}

module.exports = { sign, rebroadcast, signedIntent, receiveTerms, SignRefused, orderParams, orderCall, OPEN_PUSH_MS, SIGN_WITHIN_MS, LIMITS };
