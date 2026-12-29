/**
 * GMX v2 orders the user's own wallet sends (docs/GMX.md). RektBull prepares the transaction; the wallet signs and
 * sends it to GMX's ExchangeRouter; GMX's keepers execute it at GMX's oracle price, or cancel it. Nothing here signs.
 *
 * Every order:
 *  - pays only the user: `receiver` and `cancellationReceiver` are the wallet itself (GMX refuses any other receiver for
 *    a subaccount, and RektBull never names one), no callback contract, no swap path;
 *  - carries RektBull's GMX referral code (GMX_REFERRAL_CODE) only for a trader with no code of their own (GMX itself
 *    never replaces one: ReferralUtils.setTraderReferralCode), and only while GMX records it as GMX_REFERRAL_OWNER's.
 *    It gives the trader GMX's referral discount on GMX's own position fee and RektBull the affiliate share of it;
 *  - names RektBull's UI fee receiver (GMX_UI_FEE_RECEIVER): GMX fixes the receiver's rate into the order when it's
 *    created and takes the fee only when the order executes. The rate is read onchain first, and RektBull prepares no
 *    order while it's higher than GMX_UI_FEE_TENTHS_BPS allows;
 *  - carries an execution fee in ETH for GMX's keepers, from GMX's own formula and settings read now, with headroom
 *    for the gas price to move; GMX refunds what the keeper doesn't use to the wallet;
 *  - has an acceptable price: GMX cancels a market order instead of filling it beyond the user's slippage.
 *
 * Collateral is native USDC. An open asks for one exact USDC approval to GMX's Router when the allowance is short
 * (the Router moves it into GMX's order vault in the same transaction as the order); never an unlimited one.
 */
const { ethers } = require('ethers');
const C = require('./constants');
const chain = require('./chain');
const markets = require('./markets');
const env = require('../config/env');
const logger = require('../config/logger');

class OrderRefused extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const refuse = (code, message, status) => { throw new OrderRefused(code, message, status); };

const ZERO = '0x0000000000000000000000000000000000000000';
const ZERO32 = '0x' + '0'.repeat(64);
const BPS = 10000n;
const FEE_HEADROOM = 2n; // the execution fee is twice GMX's minimum at today's gas price; GMX refunds the unused part
const MAX_SLIPPAGE_BPS = 300;
const DEFAULT_SLIPPAGE_BPS = 50;
const MAX_PRICE_AGE_MS = 5 * 60 * 1000;

const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const lower = a => String(a || '').toLowerCase();
const usd = v => C.toNumber(v, 30);

/** A decimal string as a whole number of `decimals` places (extra places cut off, never rounded up). */
function units(value, decimals, what) {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) refuse('bad_amount', `${what} must be a positive number.`);
  const [whole, frac = ''] = s.split('.');
  const out = BigInt(whole + frac.slice(0, decimals).padEnd(decimals, '0'));
  if (out <= 0n) refuse('bad_amount', `${what} must be more than zero.`);
  return out;
}

const slippage = v => {
  if (v === undefined || v === null || v === '') return BigInt(DEFAULT_SLIPPAGE_BPS);
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_SLIPPAGE_BPS) refuse('bad_slippage', `Slippage is in basis points, from 1 to ${MAX_SLIPPAGE_BPS} (3%).`);
  return BigInt(n);
};

/** The fee settings: the receiver, and the most its onchain rate may be (a GMX factor, 30 decimals). */
function feeSettings() {
  const receiver = env.gmxUiFeeReceiver || null;
  // tenths of a basis point: 1 = 0.001% = 1e-5, which is 1e25 in GMX's 30-decimal factors.
  return { receiver, maxFactor: BigInt(env.gmxUiFeeTenthsBps) * 10n ** 25n };
}

/** GMX's minimum execution fee for one order at `gasPrice` (GasUtils.adjustGasLimitForEstimate), with headroom. */
function executionFee(s, kind) {
  const estimated = kind === 'increase'
    ? s.INCREASE_ORDER_GAS_LIMIT
    : s.DECREASE_ORDER_GAS_LIMIT + s.SINGLE_SWAP_GAS_LIMIT; // the decrease swaps profit into the collateral: one swap
  const oraclePrices = 3n; // GasUtils.estimateOrderOraclePriceCount(swapPath.length = 0)
  const gasLimit = s.ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1 + s.ESTIMATED_GAS_FEE_PER_ORACLE_PRICE * oraclePrices
    + (estimated * s.ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR) / C.PRECISION;
  const min = gasLimit * s.gasPrice;
  return { min, fee: min * FEE_HEADROOM, gasLimit };
}

/** The acceptable price: the worst GMX may fill at. Buying (opening a long, closing a short) pays up to the max price. */
function acceptable(price, buying, slip) {
  return buying ? (price * (BPS + slip)) / BPS : (price * (BPS - slip)) / BPS;
}

/** The order's parameters, as GMX's ExchangeRouter.createOrder takes them. */
function params({ wallet, receiverFee, referralCode = ZERO32, market, type, isLong, sizeUsd, collateral = 0n, trigger = 0n, acceptablePrice, fee, autoCancel = false }) {
  const decrease = type !== C.ORDER_TYPE.MarketIncrease;
  return {
    addresses: {
      receiver: wallet, cancellationReceiver: wallet, callbackContract: ZERO, uiFeeReceiver: receiverFee || ZERO,
      market, initialCollateralToken: C.ADDRESSES.usdc, swapPath: [],
    },
    numbers: {
      sizeDeltaUsd: sizeUsd, initialCollateralDeltaAmount: collateral, triggerPrice: trigger, acceptablePrice,
      executionFee: fee, callbackGasLimit: 0n, minOutputAmount: 0n, validFromTime: 0n,
    },
    orderType: type,
    decreasePositionSwapType: decrease ? C.SWAP_TYPE.SwapPnlTokenToCollateralToken : C.SWAP_TYPE.NoSwap,
    isLong, shouldUnwrapNativeToken: false, autoCancel, referralCode, dataList: [],
  };
}

const enc = (fn, args) => C.EXCHANGE_ROUTER.encodeFunctionData(fn, args);

/**
 * RektBull's referral code for this trader's orders, or none: none is set on this server; GMX doesn't record the code
 * as GMX_REFERRAL_OWNER's (unregistered, or someone else's: a trader must never be given a code whose rewards go
 * elsewhere); or the trader has a code of their own, which GMX keeps (so RektBull sends none and says so).
 */
// The referral reads are optional: past this wait, an order goes without the code (an uncached read can take RPC
// fallbacks, and a close or a stop-loss must not wait on it). A late answer still fills the cache.
const REFERRAL_WAIT = { ms: 1500 };
function bounded(promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${REFERRAL_WAIT.ms} ms`)), REFERRAL_WAIT.ms); });
  promise.catch(() => {}); // a read that fails after the wait is already answered
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function referral(wallet) {
  const name = env.gmxReferralCode;
  if (!name || !env.gmxReferralOwner) return { code: ZERO32, summary: null };
  const code32 = ethers.encodeBytes32String(name);
  let info, own;
  try {
    [info, own] = await bounded(Promise.all([chain.referralCode(code32), chain.traderReferralCode(wallet)]));
  } catch (err) {
    // The referral code is optional: a failed read never blocks an order (above all a close or a stop-loss).
    logger.warn('GMX referral lookup failed: sending no referral code', { code: name, error: err.message });
    return { code: ZERO32, summary: null };
  }
  if (info.owner !== env.gmxReferralOwner) {
    logger.warn('GMX referral code not sent: GMX does not record it as GMX_REFERRAL_OWNER\'s', { code: name, owner: info.owner });
    return { code: ZERO32, summary: null };
  }
  // Of GMX's own position fee: totalRebate back, discountShare of it to the trader (ReferralUtils.getReferralInfo).
  const discountPct = (info.total_rebate_bps * info.discount_share_bps) / 1e6;
  const rewardPct = info.total_rebate_bps / 100 - discountPct;
  if (own !== ZERO32 && own.toLowerCase() !== code32.toLowerCase()) {
    return { code: ZERO32, summary: { code: name, applies: false, note: 'Your own GMX referral code stays on your account; RektBull sends none.' } };
  }
  return {
    code: code32,
    summary: { code: name, applies: true, discount_pct: discountPct, reward_pct: rewardPct, note: `RektBull's GMX referral code (${name}): ${discountPct}% off GMX's own position fee, and ${rewardPct}% of it to RektBull from GMX. GMX keeps a code you already have; you can change it on GMX at any time.` },
  };
}

/** What every prepare needs: the market (prices read now), GMX's settings, the fee rate checked. */
async function context(marketAddress) {
  if (!isAddress(marketAddress)) refuse('bad_market', 'Pick a GMX market.');
  const m = await markets.market(marketAddress, { fresh: true });
  if (!m) refuse('unknown_market', 'That isn\'t a GMX market RektBull trades (listed, with USDC as its collateral).', 404);
  if (m.min_price === null || m.max_price === null || m.max_price <= 0n) refuse('no_price', `GMX's API gave no price for ${m.symbol} just now, so nothing was prepared.`, 503);
  if (m.price_at && Date.now() - m.price_at > MAX_PRICE_AGE_MS) refuse('stale_price', `GMX's price for ${m.symbol} is more than five minutes old, so nothing was prepared. Try again shortly.`, 503);
  const { receiver, maxFactor } = feeSettings();
  const s = await chain.settings({ market: m.market, uiFeeReceiver: receiver });
  if (receiver && s.UI_FEE_FACTOR > maxFactor) {
    refuse('fee_too_high', `RektBull's fee on GMX is set higher onchain (${(usd(s.UI_FEE_FACTOR) * 100).toFixed(4)}%) than this server allows (${(usd(maxFactor) * 100).toFixed(4)}%), so no order was prepared. The owner has been asked to fix it.`, 503);
  }
  return { m, s, receiver, feeFactor: receiver ? s.UI_FEE_FACTOR : 0n };
}

function feeNote(receiver, feeFactor) {
  if (receiver && feeFactor === 0n) return { receiver, rate_pct: 0, note: 'RektBull\'s fee receiver has no rate set on GMX yet, so these orders carry no RektBull fee.' };
  return receiver
    ? { receiver, rate_pct: usd(feeFactor) * 100, note: `RektBull's fee is ${(usd(feeFactor) * 100).toFixed(4).replace(/\.?0+$/, '')}% of the position size the order opens or closes, fixed into the order when it's created and taken by GMX only when it executes.` }
    : { receiver: null, rate_pct: 0, note: 'No fee receiver is set on this server (GMX_UI_FEE_RECEIVER), so these orders carry no RektBull fee.' };
}

/** A take-profit or stop-loss for a position of `sizeUsd`, at `price` dollars. */
function trigger({ ctx, wallet, isLong, kind, price, sizeUsd, slip, fee }) {
  const { m } = ctx;
  const raw = units(price, 30 - m.index_decimals, kind === 'take_profit' ? 'The take-profit price' : 'The stop-loss price');
  const mid = (m.min_price + m.max_price) / 2n;
  // A long's take-profit is above the price and its stop below; a short's the other way round.
  const above = (kind === 'take_profit') === isLong;
  if (above && raw <= mid) refuse('bad_trigger', `The ${kind === 'take_profit' ? 'take-profit' : 'stop-loss'} for a ${isLong ? 'long' : 'short'} must be above the price now.`);
  if (!above && raw >= mid) refuse('bad_trigger', `The ${kind === 'take_profit' ? 'take-profit' : 'stop-loss'} for a ${isLong ? 'long' : 'short'} must be below the price now.`);
  const type = kind === 'take_profit' ? C.ORDER_TYPE.LimitDecrease : C.ORDER_TYPE.StopLossDecrease;
  return params({
    wallet, receiverFee: ctx.receiver, referralCode: ctx.referral.code, market: m.market, type, isLong, sizeUsd, trigger: raw,
    acceptablePrice: acceptable(raw, !isLong, slip), fee, autoCancel: true, // cancelled by GMX when the position closes
  });
}

/**
 * Open (or add to) a position: { market, side: 'long'|'short', collateral (USDC), leverage, slippage_bps?,
 * take_profit?, stop_loss? }. `fitLeverage` lowers a leverage above the most allowed to it instead of refusing. The wallet sends one ExchangeRouter.multicall: the execution fees to GMX's order vault,
 * the USDC collateral to it, the market order, and any take-profit or stop-loss.
 */
async function open(wallet, body = {}, { fitLeverage = false, stopWithinRoom = false } = {}) {
  const side = body.side;
  if (side !== 'long' && side !== 'short') refuse('bad_side', 'Pick long or short.');
  const isLong = side === 'long';
  const collateral = units(body.collateral, C.USDC_DECIMALS, 'The collateral');
  let lev = Number(body.leverage);
  if (!Number.isFinite(lev) || lev < 1.1) refuse('bad_leverage', 'Leverage must be at least 1.1×.');
  const slip = slippage(body.slippage_bps);
  const ctx = { ...(await context(body.market)), referral: await referral(wallet) };
  const { m, s } = ctx;

  const { gmxMax, gmxRoom, maxLev } = leverageCap(s);
  // A copy (gmx/copy.js) asks for the trader's leverage, capped by the user's: brought down to what's allowed here.
  if (fitLeverage) lev = fitLeverageTo(s, lev);
  if (lev > maxLev) refuse('too_much_leverage', `The most leverage here is ${maxLev}× (${gmxMax ? `GMX allows ${gmxMax}× on ${m.symbol} before its fees; RektBull leaves room for them` : 'this server\'s limit'}${gmxRoom && env.gmxMaxLeverage < gmxRoom ? `, and RektBull's cap is ${env.gmxMaxLeverage}×` : ''}).`);

  const collateralUsd = collateral * 10n ** BigInt(30 - C.USDC_DECIMALS); // USDC counted at $1, as GMX's minimums are
  // Twice GMX's minimum: GMX checks the minimum after its fees come out of the collateral.
  if (collateralUsd < 2n * s.MIN_COLLATERAL_USD) refuse('too_small', `GMX needs at least $${usd(s.MIN_COLLATERAL_USD)} of collateral after its fees; RektBull asks for at least $${usd(2n * s.MIN_COLLATERAL_USD)}.`);
  const sizeUsd = (collateralUsd * BigInt(Math.round(lev * 100))) / 100n;
  if (sizeUsd < s.MIN_POSITION_SIZE_USD) refuse('too_small', `GMX's smallest position is $${usd(s.MIN_POSITION_SIZE_USD)}.`);
  const room = isLong ? m.liquidity_long_usd : m.liquidity_short_usd;
  if (room !== null && usd(sizeUsd) > room) refuse('no_liquidity', `GMX has room for $${Math.floor(room).toLocaleString('en-US')} more ${side} on ${m.symbol} just now; this order is $${Math.round(usd(sizeUsd)).toLocaleString('en-US')}.`, 409);

  const inc = executionFee(s, 'increase');
  const dec = executionFee(s, 'decrease');
  const orders = [params({
    wallet, receiverFee: ctx.receiver, referralCode: ctx.referral.code, market: m.market, type: C.ORDER_TYPE.MarketIncrease, isLong, sizeUsd, collateral,
    acceptablePrice: acceptable(isLong ? m.max_price : m.min_price, isLong, slip), fee: inc.fee,
  })];
  if (body.take_profit) orders.push(trigger({ ctx, wallet, isLong, kind: 'take_profit', price: body.take_profit, sizeUsd, slip, fee: dec.fee }));
  if (body.stop_loss) {
    const stop = trigger({ ctx, wallet, isLong, kind: 'stop_loss', price: body.stop_loss, sizeUsd, slip, fee: dec.fee });
    // A copy's stop-loss (gmx/copy.js) checked again on this read of GMX's settings, at the leverage this order opens at:
    // the copy worked out its room on an earlier read, and GMX may have raised the market's minimum collateral since
    // (the #260 review). One past where GMX liquidates first is refused, never sent.
    const room = stopWithinRoom ? stopRoomPct(s, lev) : null;
    if (room !== null) {
      const mid = (m.min_price + m.max_price) / 2n;
      const away = Number(((isLong ? mid - stop.numbers.triggerPrice : stop.numbers.triggerPrice - mid) * 1000000n) / mid) / 10000;
      if (!(away <= room)) refuse('stop_past_liquidation', `GMX would liquidate this copy (${lev}×) within a ${Math.max(room, 0).toFixed(2)}% move, before its ${away.toFixed(2)}% stop-loss: GMX's settings changed as it was prepared. Try again.`, 409);
    }
    orders.push(stop);
  }

  const value = orders.reduce((n, o) => n + o.numbers.executionFee, 0n);
  const w = await chain.wallet(wallet);
  if (w.usdc < collateral) refuse('not_enough_usdc', `This wallet has ${Number(w.usdc) / 1e6} USDC on Arbitrum; the order needs ${Number(collateral) / 1e6}.`, 409);
  if (w.eth < value) refuse('not_enough_eth', `GMX's keepers need ${Number(value) / 1e18} ETH on Arbitrum for the execution fee (most of it is refunded); this wallet has ${Number(w.eth) / 1e18}.`, 409);

  const data = [];
  orders.forEach((o, i) => {
    data.push(enc('sendWnt', [C.ADDRESSES.orderVault, o.numbers.executionFee]));
    if (i === 0) data.push(enc('sendTokens', [C.ADDRESSES.usdc, C.ADDRESSES.orderVault, collateral]));
    data.push(enc('createOrder', [o]));
  });
  const calls = [];
  if (w.allowance < collateral) {
    calls.push({ to: C.ADDRESSES.usdc, data: C.ERC20.encodeFunctionData('approve', [C.ADDRESSES.router, collateral]), value: '0x0', label: `Let GMX's Router move exactly ${Number(collateral) / 1e6} USDC (for this order only)` });
  }
  calls.push({ to: C.ADDRESSES.exchangeRouter, data: enc('multicall', [data]), value: '0x' + value.toString(16), label: `Open a ${lev}× ${side} on ${m.symbol} with ${Number(collateral) / 1e6} USDC${orders.length > 1 ? ', with ' + orders.slice(1).map(o => (o.orderType === C.ORDER_TYPE.LimitDecrease ? 'a take-profit' : 'a stop-loss')).join(' and ') : ''}` });

  return {
    chain_id: C.CHAIN_HEX, atomic: false, calls,
    summary: {
      action: 'open', market: m.market, symbol: m.symbol, side, leverage: lev, collateral_usdc: Number(collateral) / 1e6, size_usd: usd(sizeUsd),
      price: m.price, acceptable_price: markets.priceUsd(orders[0].numbers.acceptablePrice, m.index_decimals), slippage_bps: Number(slip),
      execution_fee_eth: Number(value) / 1e18, take_profit: body.take_profit || null, stop_loss: body.stop_loss || null,
      max_leverage: maxLev, fee: feeNote(ctx.receiver, ctx.feeFactor), referral: ctx.referral.summary, source: C.SOURCE,
    },
  };
}

/** The wallet's position on `market`, `side`, with USDC collateral, or a refusal. */
async function position(wallet, market, isLong) {
  const p = (await chain.positions(wallet)).find(x => x.market === lower(market) && x.is_long === isLong && x.collateral_token === C.ADDRESSES.usdc && x.size_usd > 0n);
  if (!p) refuse('no_position', `There's no ${isLong ? 'long' : 'short'} with USDC collateral on that market in this wallet.`, 404);
  return p;
}

/**
 * Close all or part of a position: { market, side, percent (1-100, default 100), slippage_bps? }. A part takes back
 * the same part of the collateral; GMX keeps it in the position instead if taking it would leave too little.
 */
async function close(wallet, body = {}) {
  const side = body.side;
  if (side !== 'long' && side !== 'short') refuse('bad_side', 'Say which position: long or short.');
  const isLong = side === 'long';
  const pct = body.percent === undefined || body.percent === null || body.percent === '' ? 100 : Number(body.percent);
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) refuse('bad_percent', 'Close from 1% to 100% of the position.');
  const slip = slippage(body.slippage_bps);
  const ctx = { ...(await context(body.market)), referral: await referral(wallet) };
  const { m, s } = ctx;
  const p = await position(wallet, m.market, isLong);
  const sizeUsd = pct === 100 ? p.size_usd : (p.size_usd * BigInt(pct)) / 100n;
  const collateral = pct === 100 ? 0n : (p.collateral_amount * BigInt(pct)) / 100n; // a full close returns all of it
  if (pct < 100 && p.size_usd - sizeUsd < s.MIN_POSITION_SIZE_USD) refuse('too_small', `That would leave less than GMX's smallest position ($${usd(s.MIN_POSITION_SIZE_USD)}): close all of it instead.`);
  const dec = executionFee(s, 'decrease');
  const o = params({
    wallet, receiverFee: ctx.receiver, referralCode: ctx.referral.code, market: m.market, type: C.ORDER_TYPE.MarketDecrease, isLong, sizeUsd, collateral,
    acceptablePrice: acceptable(isLong ? m.min_price : m.max_price, !isLong, slip), fee: dec.fee,
  });
  return {
    chain_id: C.CHAIN_HEX, atomic: false,
    calls: [{ to: C.ADDRESSES.exchangeRouter, data: enc('multicall', [[enc('sendWnt', [C.ADDRESSES.orderVault, dec.fee]), enc('createOrder', [o])]]), value: '0x' + dec.fee.toString(16), label: `Close ${pct}% of your ${side} on ${m.symbol}` }],
    summary: {
      action: 'close', market: m.market, symbol: m.symbol, side, percent: pct, size_usd: usd(sizeUsd), price: m.price, slippage_bps: Number(slip),
      execution_fee_eth: Number(dec.fee) / 1e18, fee: feeNote(ctx.receiver, ctx.feeFactor), referral: ctx.referral.summary, source: C.SOURCE,
    },
  };
}

/** A take-profit or stop-loss on an open position: { market, side, kind: 'take_profit'|'stop_loss', price, slippage_bps? }. */
async function protect(wallet, body = {}) {
  const side = body.side;
  if (side !== 'long' && side !== 'short') refuse('bad_side', 'Say which position: long or short.');
  if (body.kind !== 'take_profit' && body.kind !== 'stop_loss') refuse('bad_kind', 'Pick a take-profit or a stop-loss.');
  const isLong = side === 'long';
  const slip = slippage(body.slippage_bps);
  const ctx = { ...(await context(body.market)), referral: await referral(wallet) };
  const p = await position(wallet, ctx.m.market, isLong);
  const dec = executionFee(ctx.s, 'decrease');
  const o = trigger({ ctx, wallet, isLong, kind: body.kind, price: body.price, sizeUsd: p.size_usd, slip, fee: dec.fee });
  const what = body.kind === 'take_profit' ? 'take-profit' : 'stop-loss';
  return {
    chain_id: C.CHAIN_HEX, atomic: false,
    calls: [{ to: C.ADDRESSES.exchangeRouter, data: enc('multicall', [[enc('sendWnt', [C.ADDRESSES.orderVault, dec.fee]), enc('createOrder', [o])]]), value: '0x' + dec.fee.toString(16), label: `Set a ${what} at $${body.price} on your ${side} on ${ctx.m.symbol}` }],
    summary: { action: body.kind, market: ctx.m.market, symbol: ctx.m.symbol, side, price: Number(body.price), size_usd: usd(p.size_usd), execution_fee_eth: Number(dec.fee) / 1e18, fee: feeNote(ctx.receiver, ctx.feeFactor), referral: ctx.referral.summary, source: C.SOURCE },
  };
}

/** Cancel one of the wallet's open orders: { key }. GMX itself lets only the order's own account cancel it. */
async function cancel(wallet, body = {}) {
  const key = String(body.key || '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) refuse('bad_order', 'Say which order to cancel.');
  const o = (await chain.orders(wallet, { key })).find(x => lower(x.key) === lower(key));
  if (!o) refuse('no_order', 'That order isn\'t open in this wallet (it may have executed or been cancelled already).', 404);
  return {
    chain_id: C.CHAIN_HEX, atomic: false,
    calls: [{ to: C.ADDRESSES.exchangeRouter, data: enc('cancelOrder', [key]), value: '0x0', label: `Cancel your ${o.type} order` }],
    summary: { action: 'cancel', key, type: o.type, market: o.market, source: C.SOURCE },
  };
}

/** Whether GMX records RektBull's referral code (GMX_REFERRAL_CODE) as GMX_REFERRAL_OWNER's, so the page may mention it; false on any failed read. */
async function referralLive() {
  if (!env.gmxReferralCode || !env.gmxReferralOwner) return false;
  try { return (await bounded(chain.referralCode(ethers.encodeBytes32String(env.gmxReferralCode)))).owner === env.gmxReferralOwner; }
  catch (err) { logger.warn('GMX referral lookup failed', { code: env.gmxReferralCode, error: err.message }); return false; }
}

/**
 * How far the price can move against a position at `lev` before GMX liquidates it, in percent, less a margin for GMX's
 * fees (GX2-7): GMX liquidates once the collateral left is under the market's minimum collateral factor of the size
 * (MIN_COLLATERAL_FACTOR in its DataStore, `s` from chain.settings({ market })), before its closing, borrowing and
 * funding fees. A stop-loss must trigger within this to be reached. null when the factor or the leverage is unknown.
 */
const LIQ_FEE_MARGIN_PCT = 0.5;
/**
 * GMX's own leverage limit for a market (1 / its minimum collateral factor), and the server's. GMX checks it after
 * taking its fees from the collateral, so RektBull stays 10% under it: an order right at GMX's limit would be cancelled
 * at execution, and the user would pay the keeper for nothing.
 */
function leverageCap(s) {
  const gmxMax = s.MIN_COLLATERAL_FACTOR > 0n ? Number(C.PRECISION * 100n / s.MIN_COLLATERAL_FACTOR) / 100 : null;
  const gmxRoom = gmxMax ? Math.floor(gmxMax * 9) / 10 : null;
  return { gmxMax, gmxRoom, maxLev: Math.min(env.gmxMaxLeverage, gmxRoom || env.gmxMaxLeverage) };
}

/** A leverage above the most allowed in this market, brought down to it (as `open` does with `fitLeverage`). */
function fitLeverageTo(s, lev) {
  const { maxLev } = leverageCap(s);
  return lev > maxLev ? Math.floor(maxLev * 10) / 10 : lev;
}

function stopRoomPct(s, lev) {
  if (!(Number(lev) > 0) || !(s?.MIN_COLLATERAL_FACTOR > 0n)) return null;
  const mcf = Number((s.MIN_COLLATERAL_FACTOR * 1000000n) / C.PRECISION) / 10000; // percent of the size
  return 100 / Number(lev) - mcf - LIQ_FEE_MARGIN_PCT;
}

module.exports = { open, close, protect, cancel, referral, referralLive, REFERRAL_WAIT, executionFee, acceptable, units, feeSettings, stopRoomPct, leverageCap, fitLeverageTo, LIQ_FEE_MARGIN_PCT, OrderRefused, MAX_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS };
