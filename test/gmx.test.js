/**
 * GMX v2 perps (docs/GMX.md): the orders RektBull prepares for the user's wallet (who they pay, the fee receiver and
 * its onchain rate, GMX's execution-fee formula, acceptable prices, exact approvals), the account read through GMX's
 * Reader, the refusals, and the routes (with a database, when TEST_DATABASE_URL is set). Arbitrum and GMX's API are
 * stand-ins here; a live simulation of the same orders is in docs/GMX.md, "Checked live".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const RECEIVER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '' });
delete process.env.GMX_MAX_LEVERAGE;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const orders = require('../src/gmx/orders');

const U = ethers.Wallet.createRandom().address.toLowerCase();
// Stand-ins for GMX's API and Arbitrum (test/helpers/gmxChain.js).
const { C, gmxApi, api, chainState, position, order, ETH_MARKET, BTC_MARKET, e30, GAS_PRICE } = require('./helpers/gmxChain').install({ U, RECEIVER });

/** The multicall's inner calls, decoded. */
function inner(call) {
  assert.equal(call.to, C.ADDRESSES.exchangeRouter);
  const [data] = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', call.data);
  return data.map(d => C.EXCHANGE_ROUTER.parseTransaction({ data: d }));
}
const fresh = () => { gmxApi._reset(); require('../src/lib/cache')._clear?.(); };
const refused = async (p, code) => assert.rejects(p, err => { assert.equal(err.code, code, err.message); return true; });

// GMX's formula (GasUtils.adjustGasLimitForEstimate) with the settings above, doubled for headroom.
const INCREASE_FEE = (130000n + 330000n * 3n + 3000000n) * GAS_PRICE * 2n;
const DECREASE_FEE = (130000n + 330000n * 3n + 3000000n + 1000000n) * GAS_PRICE * 2n;

/* ── tests ── */

test('the keys: GMX\'s DataStore keys as Keys.sol builds them', () => {
  const name = s => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string'], [s]));
  assert.equal(C.KEYS.MAX_UI_FEE_FACTOR, name('MAX_UI_FEE_FACTOR'));
  assert.equal(C.uiFeeFactorKey(RECEIVER), ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'address'], [name('UI_FEE_FACTOR'), RECEIVER])));
  assert.equal(C.minCollateralFactorKey(ETH_MARKET), ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'address'], [name('MIN_COLLATERAL_FACTOR'), ETH_MARKET])));
});

test('markets: listed, with USDC collateral, priced from GMX\'s oracle', async () => {
  fresh();
  const { markets, source } = await require('../src/gmx/markets').list();
  assert.deepEqual(markets.map(m => m.symbol), ['ETH', 'BTC'], 'unlisted, swap-only and non-USDC markets are left out; deepest first');
  assert.equal(markets[0].price, 2000);
  assert.equal(markets[1].price, 60000);
  assert.deepEqual([markets[0].oi_long_usd, markets[0].liquidity_short_usd], [3000000, 1000]);
  assert.match(source, /GMX/);
});

test('open: one multicall that pays only the wallet, names RektBull\'s receiver, and asks an exact approval', async () => {
  fresh();
  chainState.allowance = 0n;
  const prep = await orders.open(U, { market: ETH_MARKET, side: 'long', collateral: '20', leverage: 5, take_profit: '2400', stop_loss: '1800' });
  assert.deepEqual([prep.chain_id, prep.atomic, prep.calls.length], ['0xa4b1', false, 2]);

  // The approval: exactly this order's USDC, to GMX's Router.
  const approve = C.ERC20.parseTransaction({ data: prep.calls[0].data });
  assert.equal(prep.calls[0].to, C.ADDRESSES.usdc);
  assert.deepEqual([approve.name, approve.args[0].toLowerCase(), approve.args[1]], ['approve', C.ADDRESSES.router, 20000000n]);

  // The order: fee to the vault, collateral to the vault, the market increase, then the take-profit and stop-loss.
  const steps = inner(prep.calls[1]);
  assert.deepEqual(steps.map(s => s.name), ['sendWnt', 'sendTokens', 'createOrder', 'sendWnt', 'createOrder', 'sendWnt', 'createOrder']);
  assert.deepEqual([steps[0].args[0].toLowerCase(), steps[0].args[1]], [C.ADDRESSES.orderVault, INCREASE_FEE]);
  assert.deepEqual([steps[1].args[0].toLowerCase(), steps[1].args[1].toLowerCase(), steps[1].args[2]], [C.ADDRESSES.usdc, C.ADDRESSES.orderVault, 20000000n]);
  assert.deepEqual([steps[3].args[1], steps[5].args[1]], [DECREASE_FEE, DECREASE_FEE]);
  assert.equal(BigInt(prep.calls[1].value), INCREASE_FEE + 2n * DECREASE_FEE, 'the value sent is exactly the execution fees');

  for (const s of [steps[2], steps[4], steps[6]]) {
    const p = s.args[0];
    assert.equal(p.addresses.receiver.toLowerCase(), U, 'everything pays the wallet itself');
    assert.equal(p.addresses.cancellationReceiver.toLowerCase(), U);
    assert.equal(p.addresses.callbackContract, ethers.ZeroAddress, 'no callback contract');
    assert.equal(p.addresses.uiFeeReceiver.toLowerCase(), RECEIVER, 'RektBull\'s fee receiver');
    assert.equal(p.addresses.market.toLowerCase(), ETH_MARKET);
    assert.equal(p.addresses.initialCollateralToken.toLowerCase(), C.ADDRESSES.usdc);
    assert.deepEqual([p.addresses.swapPath.length, p.dataList.length, p.referralCode], [0, 0, ethers.ZeroHash], 'no swaps, no data, no referral code');
    assert.deepEqual([p.numbers.callbackGasLimit, p.numbers.validFromTime, p.shouldUnwrapNativeToken, p.isLong], [0n, 0n, false, true]);
  }
  const [inc, tp, sl] = [steps[2].args[0], steps[4].args[0], steps[6].args[0]];
  assert.equal(Number(inc.orderType), C.ORDER_TYPE.MarketIncrease);
  assert.equal(inc.numbers.sizeDeltaUsd, 100n * e30, '20 USDC at 5×');
  assert.equal(inc.numbers.initialCollateralDeltaAmount, 20000000n);
  assert.equal(inc.numbers.acceptablePrice, (2001n * 10n ** 12n * 10050n) / 10000n, 'a long pays at most the max price plus 0.5%');
  assert.equal(inc.numbers.executionFee, INCREASE_FEE);
  assert.deepEqual([Number(inc.decreasePositionSwapType), inc.autoCancel], [C.SWAP_TYPE.NoSwap, false]);

  assert.equal(Number(tp.orderType), C.ORDER_TYPE.LimitDecrease);
  assert.equal(tp.numbers.triggerPrice, 2400n * 10n ** 12n);
  assert.equal(tp.numbers.acceptablePrice, (2400n * 10n ** 12n * 9950n) / 10000n, 'a long\'s exit sells at no less than the trigger less slippage');
  assert.equal(Number(sl.orderType), C.ORDER_TYPE.StopLossDecrease);
  assert.equal(sl.numbers.triggerPrice, 1800n * 10n ** 12n);
  for (const p of [tp, sl]) {
    assert.deepEqual([p.numbers.sizeDeltaUsd, p.numbers.initialCollateralDeltaAmount, p.autoCancel], [100n * e30, 0n, true], 'cancelled by GMX when the position closes');
    assert.equal(Number(p.decreasePositionSwapType), C.SWAP_TYPE.SwapPnlTokenToCollateralToken, 'profit comes back as USDC');
  }
  assert.deepEqual([prep.summary.fee.receiver, prep.summary.fee.rate_pct], [RECEIVER, 0.01]);
  assert.equal(prep.summary.acceptable_price, 2011.005, 'the summary shows the acceptable price in dollars');

  // Enough allowance already: no approval asked.
  chainState.allowance = 20000000n;
  const again = await orders.open(U, { market: ETH_MARKET, side: 'short', collateral: '20', leverage: 2 });
  assert.equal(again.calls.length, 1);
  const short = inner(again.calls[0])[2].args[0];
  assert.equal(short.isLong, false);
  assert.equal(short.numbers.acceptablePrice, (1999n * 10n ** 12n * 9950n) / 10000n, 'a short sells at no less than the min price less slippage');
});

test('open: the refusals', async () => {
  fresh();
  chainState.allowance = 0n;
  const ok = { market: ETH_MARKET, side: 'long', collateral: '20', leverage: 5 };
  await refused(orders.open(U, { ...ok, market: '0x' + '11'.repeat(20) }), 'unknown_market');
  await refused(orders.open(U, { ...ok, side: 'up' }), 'bad_side');
  await refused(orders.open(U, { ...ok, collateral: '-1' }), 'bad_amount');
  await refused(orders.open(U, { ...ok, collateral: '1.99' }), 'too_small'); // twice GMX's $1 minimum, for its fees
  await refused(orders.open(U, { ...ok, leverage: 51 }), 'too_much_leverage'); // RektBull's 50× (GMX allows 200× here)
  await refused(orders.open(U, { ...ok, market: BTC_MARKET, leverage: 22.6 }), 'too_much_leverage'); // 10% under GMX's 25× on this market
  assert.equal((await orders.open(U, { ...ok, market: BTC_MARKET, leverage: 22.5 })).summary.max_leverage, 22.5);
  await refused(orders.open(U, { ...ok, slippage_bps: 301 }), 'bad_slippage');
  await refused(orders.open(U, { ...ok, side: 'short', collateral: '500', leverage: 3 }), 'no_liquidity'); // $1,000 of room for shorts
  await refused(orders.open(U, { ...ok, take_profit: '1900' }), 'bad_trigger'); // a long's take-profit below the price
  await refused(orders.open(U, { ...ok, stop_loss: '2100' }), 'bad_trigger');
  await refused(orders.open(U, { ...ok, collateral: '5000' }), 'not_enough_usdc');
  const eth = chainState.eth;
  chainState.eth = 10n ** 9n;
  await refused(orders.open(U, ok), 'not_enough_eth');
  chainState.eth = eth;

  // GMX's price more than five minutes old: nothing is prepared.
  api.pricedAt = () => Date.now() - 6 * 60 * 1000;
  fresh();
  await refused(orders.open(U, ok), 'stale_price');
  api.pricedAt = () => Date.now();
  fresh();

  // RektBull's rate set onchain above what the server allows (0.01% here): no order is prepared.
  chainState.uints[C.uiFeeFactorKey(RECEIVER)] = 2n * 10n ** 26n;
  await refused(orders.open(U, ok), 'fee_too_high');
  await refused(orders.close(U, { market: ETH_MARKET, side: 'long' }), 'fee_too_high');
  // GMX caps it at MAX_UI_FEE_FACTOR when the order is made, so a stored rate above GMX's cap counts as the cap.
  chainState.uints[C.KEYS.MAX_UI_FEE_FACTOR] = 10n ** 26n;
  assert.equal((await orders.open(U, ok)).summary.fee.rate_pct, 0.01);
  chainState.uints[C.KEYS.MAX_UI_FEE_FACTOR] = 10n ** 27n;
  chainState.uints[C.uiFeeFactorKey(RECEIVER)] = 10n ** 26n;
});

test('close, take-profit, stop-loss and cancel: only for the wallet\'s own positions and orders', async () => {
  fresh();
  chainState.positions = [position(), position({ isLong: false, market: BTC_MARKET, sizeUsd: 600n * e30, tokens: 10n ** 6n, collateral: 100n * 10n ** 6n }), position({ market: ETH_MARKET, isLong: false, collateralToken: C.ADDRESSES.weth })];
  await refused(orders.close(U, { market: BTC_MARKET, side: 'long' }), 'no_position');
  await refused(orders.close(U, { market: ETH_MARKET, side: 'short' }), 'no_position'); // its collateral is WETH: closed on GMX itself

  const all = await orders.close(U, { market: ETH_MARKET, side: 'long' });
  const [w, c] = inner(all.calls[0]);
  assert.deepEqual([w.name, w.args[1], BigInt(all.calls[0].value)], ['sendWnt', DECREASE_FEE, DECREASE_FEE]);
  const p = c.args[0];
  assert.equal(Number(p.orderType), C.ORDER_TYPE.MarketDecrease);
  assert.deepEqual([p.numbers.sizeDeltaUsd, p.numbers.initialCollateralDeltaAmount], [1000n * e30, 0n], 'all of it: GMX returns all the collateral');
  assert.equal(p.numbers.acceptablePrice, (1999n * 10n ** 12n * 9950n) / 10000n, 'a long closes at no less than the min price less slippage');
  assert.deepEqual([p.addresses.receiver.toLowerCase(), p.addresses.cancellationReceiver.toLowerCase(), p.addresses.uiFeeReceiver.toLowerCase()], [U, U, RECEIVER]);

  const half = inner((await orders.close(U, { market: ETH_MARKET, side: 'long', percent: 50 })).calls[0])[1].args[0];
  assert.deepEqual([half.numbers.sizeDeltaUsd, half.numbers.initialCollateralDeltaAmount], [500n * e30, 100n * 10n ** 6n], 'half the size takes back half the collateral');
  const short = inner((await orders.close(U, { market: BTC_MARKET, side: 'short' })).calls[0])[1].args[0];
  assert.equal(short.numbers.acceptablePrice, (60000n * 10n ** 22n * 10050n) / 10000n, 'a short closes paying at most the max price plus slippage');
  await refused(orders.close(U, { market: ETH_MARKET, side: 'long', percent: 0 }), 'bad_percent');
  chainState.positions = [position({ sizeUsd: 3n * e30 / 2n })];
  await refused(orders.close(U, { market: ETH_MARKET, side: 'long', percent: 50 }), 'too_small'); // leaves $0.75
  chainState.positions = [position()];

  const tp = inner((await orders.protect(U, { market: ETH_MARKET, side: 'long', kind: 'take_profit', price: '2500.5' })).calls[0])[1].args[0];
  assert.deepEqual([Number(tp.orderType), tp.numbers.triggerPrice, tp.numbers.sizeDeltaUsd, tp.autoCancel], [C.ORDER_TYPE.LimitDecrease, 25005n * 10n ** 11n, 1000n * e30, true]);
  await refused(orders.protect(U, { market: ETH_MARKET, side: 'long', kind: 'stop_loss', price: '2100' }), 'bad_trigger');
  await refused(orders.protect(U, { market: ETH_MARKET, side: 'long', kind: 'trailing', price: '2100' }), 'bad_kind');

  const key = '0x' + 'ab'.repeat(32);
  chainState.orders = [order(key)];
  const cancel = await orders.cancel(U, { key });
  const d = C.EXCHANGE_ROUTER.parseTransaction({ data: cancel.calls[0].data });
  assert.deepEqual([cancel.calls[0].to, d.name, d.args[0], cancel.calls[0].value], [C.ADDRESSES.exchangeRouter, 'cancelOrder', key, '0x0']);
  await refused(orders.cancel(U, { key: '0x' + 'cd'.repeat(32) }), 'no_order');
  await refused(orders.cancel(U, { key: 'nope' }), 'bad_order');
  chainState.orders = [];
  chainState.positions = [];
});

test('referral code: carried only for a trader with none, and only while GMX records it as RektBull\'s', async t => {
  const env = require('../src/config/env');
  const OWNER = '0x' + 'c0'.repeat(20);
  const saved = { code: env.gmxReferralCode, owner: env.gmxReferralOwner };
  t.after(() => Object.assign(env, { gmxReferralCode: saved.code, gmxReferralOwner: saved.owner }));
  const r = chainState.referral;
  chainState.usdc = 1000n * 10n ** 6n; chainState.allowance = 10n ** 12n; chainState.eth = 10n ** 17n;
  const body = { market: ETH_MARKET, side: 'long', collateral: '20', leverage: 5, stop_loss: '1800' };
  const codes = prep => prep.calls.flatMap(c => (c.to === C.ADDRESSES.exchangeRouter ? inner(c) : [])).filter(x => x.name === 'createOrder').map(x => x.args[0].referralCode);
  const code32 = name => ethers.encodeBytes32String(name).toLowerCase();

  // None set on the server: no code.
  Object.assign(env, { gmxReferralCode: '', gmxReferralOwner: '' });
  let prep = await orders.open(U, body);
  assert.deepEqual(codes(prep), [ethers.ZeroHash, ethers.ZeroHash]);
  assert.equal(prep.summary.referral, null);

  // Registered to RektBull's owner, and the trader has none: every order carries it, with GMX's live tier stated.
  Object.assign(env, { gmxReferralCode: 'rektbull', gmxReferralOwner: OWNER });
  r.owners[code32('rektbull')] = OWNER;
  prep = await orders.open(U, body);
  assert.deepEqual(codes(prep), [code32('rektbull'), code32('rektbull')]);
  assert.deepEqual([prep.summary.referral.applies, prep.summary.referral.discount_pct, prep.summary.referral.reward_pct], [true, 5, 5]);
  chainState.positions = [position()];
  const closing = await orders.close(U, { market: ETH_MARKET, side: 'long' });
  assert.deepEqual(codes(closing), [code32('rektbull')]);
  chainState.positions = [];

  // The trader has a code of their own: GMX would keep it, and RektBull sends none.
  r.traderCodes[U] = code32('theirs');
  prep = await orders.open(U, body);
  assert.deepEqual(codes(prep), [ethers.ZeroHash, ethers.ZeroHash]);
  assert.equal(prep.summary.referral.applies, false);
  delete r.traderCodes[U];

  // A code GMX records as someone else's, or as no one's: never sent (its rewards wouldn't come to RektBull).
  Object.assign(env, { gmxReferralCode: 'squatted' });
  r.owners[code32('squatted')] = '0x' + 'dd'.repeat(20);
  assert.deepEqual(codes(await orders.open(U, body)), [ethers.ZeroHash, ethers.ZeroHash]);
  Object.assign(env, { gmxReferralCode: 'unregistered' });
  assert.deepEqual(codes(await orders.open(U, body)), [ethers.ZeroHash, ethers.ZeroHash]);

  // The page mentions the code only while GMX records it as RektBull's.
  assert.equal(await orders.referralLive(), false, 'unregistered');
  Object.assign(env, { gmxReferralCode: 'squatted' });
  assert.equal(await orders.referralLive(), false, 'someone else\'s');
  Object.assign(env, { gmxReferralCode: 'rektbull' });
  assert.equal(await orders.referralLive(), true);

  // A failed referral read never blocks an order, above all an exit: it's prepared with no code.
  r.fail = true;
  t.after(() => { r.fail = false; });
  chainState.positions = [position()];
  const exit = await orders.close(U, { market: ETH_MARKET, side: 'long' });
  assert.deepEqual([codes(exit), exit.summary.referral], [[ethers.ZeroHash], null]);
  const stop = await orders.protect(U, { market: ETH_MARKET, side: 'long', kind: 'stop_loss', price: '1800' });
  assert.deepEqual([codes(stop), stop.summary.referral], [[ethers.ZeroHash], null]);
  Object.assign(env, { gmxReferralCode: 'not_cached' });
  assert.equal(await orders.referralLive(), false, 'a failed read');
  r.fail = false;

  // A slow referral read doesn't hold an exit (or the config) up: past the wait, the order goes without the code.
  const waitWas = orders.REFERRAL_WAIT.ms;
  t.after(() => { orders.REFERRAL_WAIT.ms = waitWas; r.delayMs = 0; });
  Object.assign(env, { gmxReferralCode: 'slow_code' });
  r.owners[code32('slow_code')] = OWNER;
  orders.REFERRAL_WAIT.ms = 100; r.delayMs = 1000;
  let started = Date.now();
  const slowExit = await orders.close(U, { market: ETH_MARKET, side: 'long' });
  assert.ok(Date.now() - started < 900, `the close waited ${Date.now() - started} ms`);
  assert.deepEqual([codes(slowExit), slowExit.summary.referral], [[ethers.ZeroHash], null]);
  started = Date.now();
  assert.equal(await orders.referralLive(), false, 'a slow read');
  assert.ok(Date.now() - started < 900);
  r.delayMs = 0;
  chainState.positions = [];
});

test('no receiver set: orders carry none, and say so', async () => {
  const env = require('../src/config/env');
  const was = env.gmxUiFeeReceiver;
  env.gmxUiFeeReceiver = '';
  try {
    fresh();
    chainState.allowance = 10n ** 9n;
    const prep = await orders.open(U, { market: ETH_MARKET, side: 'long', collateral: '20', leverage: 5 });
    assert.equal(inner(prep.calls[0])[2].args[0].addresses.uiFeeReceiver, ethers.ZeroAddress);
    assert.equal(prep.summary.fee.rate_pct, 0);
  } finally { env.gmxUiFeeReceiver = was; }
});

test('the routes: config, markets, account, and opening held to the region list and the switch', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  fresh();
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [U]);
  const token = require('../src/auth/siwe').issueToken(acct);
  const auth = { authorization: `Bearer ${token}` };
  const post = (body, h = auth) => fetch(base + '/v1/gmx/orders', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });

  const cfg = await (await fetch(base + '/v1/gmx/config')).json();
  assert.deepEqual([cfg.enabled, cfg.chain_id, cfg.fee.receiver, cfg.fee.max_pct, cfg.contracts.exchange_router], [true, 42161, RECEIVER, 0.01, C.ADDRESSES.exchangeRouter]);
  assert.equal(cfg.region.blocked, true, 'a request with no country is blocked by GMX\'s list');
  assert.equal((await (await fetch(base + '/v1/gmx/markets')).json()).markets.length, 2);

  chainState.allowance = 0n;
  chainState.positions = [position()];
  chainState.orders = [order('0x' + 'ab'.repeat(32))];
  const acc = await (await fetch(base + '/v1/gmx/account', { headers: auth })).json();
  assert.equal(acc.positions.length, 1);
  const p = acc.positions[0];
  assert.deepEqual([p.symbol, p.side, p.size_usd, p.collateral_usdc, p.leverage, p.entry_price, p.pnl_usd, p.managed_here], ['ETH', 'long', 1000, 200, 5, 2000, 0, true]);
  assert.deepEqual([acc.orders[0].type, acc.orders[0].trigger_price, acc.orders[0].ui_fee_pct], ['StopLossDecrease', 1800, 0.01]);
  assert.equal((await fetch(base + '/v1/gmx/account')).status, 401);

  // No country (tests run from none), so GMX's list blocks opening: an open is refused, a close goes through.
  const open = { action: 'open', market: ETH_MARKET, side: 'long', collateral: '20', leverage: 5 };
  assert.equal((await post(open)).status, 451);
  assert.equal((await post({ action: 'close', market: ETH_MARKET, side: 'long' })).status, 200);
  assert.equal((await post({ action: 'stop_loss', market: ETH_MARKET, side: 'long', price: '1800' })).status, 200);
  assert.equal((await post({ action: 'cancel', key: '0x' + 'ab'.repeat(32) })).status, 200);
  // With the list cleared, opening works; paused, it doesn't (and closing still does).
  await require('../src/compliance/regions').set('gmx', [], { wallet: '0xtest', reason: 'tests run from no country' });
  const ok = await post(open);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).calls.length, 2);
  await require('../src/admin/services').set('gmx', 'paused', { wallet: '0xtest', reason: 'test' });
  const paused = await post(open);
  assert.equal(paused.status, 503);
  assert.equal((await paused.json()).error, 'service_paused');
  assert.equal((await post({ action: 'close', market: ETH_MARKET, side: 'long' })).status, 200);
  assert.equal((await post({ action: 'swap' })).status, 400);
  assert.equal((await post(open, {})).status, 401);
  chainState.positions = [];
  chainState.orders = [];
});
