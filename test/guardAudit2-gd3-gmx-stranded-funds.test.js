/**
 * Signing guard audit GD-3: a GMX ExchangeRouter multicall can leave the user's USDC and ETH where anyone can take it.
 *
 * public/guard.js KINDS.gmx checks each inner call on its own: sendWnt/sendTokens must go to GMX's OrderVault, and each
 * createOrder must pay the user, with no callback and RektBull's UI fee receiver. It never checks that the funds sent
 * are consumed by a createOrder of the same multicall, nor that the transaction's value equals what sendWnt wraps.
 *
 * In GMX v2, tokens sent to the OrderVault are credited by `OrderVault.recordTransferIn(token)` to whichever
 * createOrder (any account's) runs next with that token as an increase/swap order's collateral; a decrease order, an
 * order with another collateral token, or no order at all leaves them there. And ETH a multicall carries beyond its
 * sendWnt amounts stays in the ExchangeRouter, where any caller's sendWnt can wrap it to themselves. So a compromised
 * API's "open a position" plan can strand the user's whole approved USDC (the approval amount is the API's too, any
 * amount under 2^159 passes) and any ETH, for the attacker's own next transaction to collect.
 *
 * Expected (safe) behaviour asserted here: the guard refuses a multicall whose sendTokens isn't followed by an
 * increase/swap createOrder in the same token, and whose value isn't exactly the sum of its sendWnt amounts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const gmx = require('../src/gmx/constants');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, gmxUiFeeReceiver: addr('9f') })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/gmx' } });
const send = (to, data, value = '0x0') => g.evm('eth_sendTransaction', [{ from: USER, to, data, value }], { address: USER, chainId: 42161 });
const R = gmx.EXCHANGE_ROUTER;
const A = gmx.ADDRESSES;
const vault = A.orderVault;
const order = ({ type = gmx.ORDER_TYPE.MarketIncrease, collateralToken = A.usdc } = {}) => R.encodeFunctionData('createOrder', [[
  [USER, ethers.ZeroAddress, ethers.ZeroAddress, pins.gmx.uiFeeReceiver, addr('42'), collateralToken, []],
  [1n, 1n, 0n, 1n, 1n, 0n, 0n, 0n], type, 0, true, false, false, ethers.ZeroHash, [],
]]);
const multi = (...inner) => R.encodeFunctionData('multicall', [inner]);
const ALL_USDC = 250_000n * 10n ** 6n;
const blocked = (p, what) => assert.rejects(p, err => err.code === 'rb_guard', `the guard passed ${what}`);

test('GD-3 control: the order RektBull builds (sendWnt, sendTokens, createOrder) passes', async () => {
  g.expect('allowance', { venue: 'gmx', usdc: '0.000005' }); // the collateral the user chose (audit GD-9)
  await send(A.exchangeRouter, multi(R.encodeFunctionData('sendWnt', [vault, 1n]), R.encodeFunctionData('sendTokens', [A.usdc, vault, 5n]), order()), '0x1');
  await send(A.usdc, gmx.ERC20.encodeFunctionData('approve', [A.router, 5n])); // its exact approval (an attacker's larger one: GD-9)
});

test('GD-3a: USDC sent to the OrderVault with no order to claim it is refused', async () => {
  await blocked(send(A.exchangeRouter, multi(R.encodeFunctionData('sendTokens', [A.usdc, vault, ALL_USDC]))), 'a multicall that only parks the user\'s USDC in GMX\'s OrderVault');
});

test('GD-3b: USDC sent to the OrderVault ahead of a decrease order (which doesn\'t take it) is refused', async () => {
  await blocked(send(A.exchangeRouter, multi(R.encodeFunctionData('sendWnt', [vault, 1n]), R.encodeFunctionData('sendTokens', [A.usdc, vault, ALL_USDC]),
    order({ type: gmx.ORDER_TYPE.MarketDecrease })), '0x1'), 'USDC sent ahead of a MarketDecrease, left in the vault for the next increase order');
});

test('GD-3c: USDC sent ahead of an order whose collateral is another token is refused', async () => {
  await blocked(send(A.exchangeRouter, multi(R.encodeFunctionData('sendWnt', [vault, 1n]), R.encodeFunctionData('sendTokens', [A.usdc, vault, ALL_USDC]),
    order({ collateralToken: A.weth })), '0x1'), 'USDC sent ahead of an order with WETH collateral');
});

test('GD-3d: a multicall carrying more ETH than its sendWnt wraps is refused', async () => {
  await blocked(send(A.exchangeRouter, multi(R.encodeFunctionData('sendWnt', [vault, 1n]), R.encodeFunctionData('sendTokens', [A.usdc, vault, 5n]), order()),
    ethers.toQuantity(10n ** 18n)), '1 ETH of value with a 1 wei sendWnt (the rest stays in the ExchangeRouter)');
});
