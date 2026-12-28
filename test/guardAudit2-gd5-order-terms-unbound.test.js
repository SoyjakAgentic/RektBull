/**
 * Signing guard audit GD-5: the orders a user signs as messages (CoW Swap, Polymarket) are checked only for who they
 * pay and whose they are, never for what they sell, how much, or for what in return.
 *
 * public/guard.js checkTyped: a CoW `Order` is checked for its settlement and `receiver`; a Polymarket `Order` for its
 * exchange, `signer` and `builder`. A compromised API can therefore have the wallet sign a CoW order that sells all of
 * the user's USDC for 1 wei (or 0) of a token the attacker made (the attacker fills it, or a solver routes it through
 * the attacker's pool), and a Polymarket BUY of a worthless outcome at 0.99 with all the user's pUSD (filled by the
 * attacker's resting sale). The approval before a CoW order is the API's too: any amount short of 2^159 passes.
 * Neither is listed in docs/SIGNING_GUARD.md "What it can't check" (only 0x's swaps are). The guard itself refuses a 0x
 * swap that "accepts getting nothing back" (minOut 0), but signs a CoW order with buyAmount 0.
 *
 * Expected (safe) behaviour asserted here: the guard refuses an order that accepts nothing back, and one whose tokens
 * and amounts aren't the ones the page registered from the user's own inputs (no such registration exists today).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const cow = require('../src/trade/cow');
const pmOrders = require('../src/polymarket/orders');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const JUNK = addr('66'); // a token the attacker made
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
const sign = (td, chainId) => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId });
// What the user chose on the page (the CoW card: buy WETH with 100 USDC, the plan's least back; a Polymarket buy of
// $10 of outcome 42 at up to 0.50), registered by the page from its own inputs, as public/cow.js and predictions.js do.
const AD = cow.appData({ feeBps: env.swapFeeWalletEvm ? 100 : 0, recipient: env.swapFeeWalletEvm, slippageBps: 50 }); // no fee wallet set here: no fee
const CHOSE_COW = { venue: 'cow', chainId: 8453, side: 'buy', token: '0x4200000000000000000000000000000000000006', base: 'USDC', sellAmount: '100000000', minBuy: '30000000000000000', appData: AD.json };
const CHOSE_PM = { venue: 'polymarket', tokenId: '42', side: 'BUY', usd: '10', shares: null, price: '0.5' };
const chose = w => g.expect('order', w);
const blocked = (p, what) => assert.rejects(p, err => err.code === 'rb_guard', `the guard signed ${what}`);
const ALL_USDC = String(250_000n * 10n ** 6n);

const cowOrder = over => ({
  domain: { name: 'Gnosis Protocol', version: 'v2', chainId: 8453, verifyingContract: cow.SETTLEMENT },
  types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...cow.ORDER_TYPES },
  primaryType: 'Order',
  message: { sellToken: USDC_BASE, buyToken: '0x4200000000000000000000000000000000000006', receiver: USER, sellAmount: '100000000', buyAmount: '30000000000000000', validTo: Math.floor(Date.now() / 1000) + 1200, appData: AD.hash, feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', ...over },
});

test('GD-5 control: the CoW order the user chose passes, with an approval of exactly what it sells; a larger approval is refused', async () => {
  const ERC20 = new ethers.Interface(['function approve(address,uint256)']);
  const approve = n => g.evm('eth_sendTransaction', [{ from: USER, to: USDC_BASE, data: ERC20.encodeFunctionData('approve', [cow.VAULT_RELAYER, n]), value: '0x0' }], { address: USER, chainId: 8453 });
  chose(CHOSE_COW);
  await approve(100_000_000n);
  await blocked(approve(2n ** 159n - 1n), 'an approval to CoW of more than the order sells');
  await sign(cowOrder({}), 8453);
  await blocked(approve(1n), 'an approval to CoW with no order chosen'); // the order was signed: its registration is gone
});

test('GD-5a: a CoW order that accepts nothing back is refused (as a 0x swap with minOut 0 is)', async () => {
  chose({ ...CHOSE_COW, sellAmount: ALL_USDC, minBuy: '0' }); // even if the page itself was told 0 is fine
  await blocked(sign(cowOrder({ buyAmount: '0', sellAmount: ALL_USDC }), 8453), 'a CoW order selling 250,000 USDC for nothing');
});

test('GD-5b: a CoW order selling all the user\'s USDC for 1 wei of an attacker\'s token, open for a year, is refused', async () => {
  chose(CHOSE_COW);
  await blocked(sign(cowOrder({ buyToken: JUNK, sellAmount: ALL_USDC, buyAmount: '1', validTo: Math.floor(Date.now() / 1000) + 365 * 86400, partiallyFillable: true }), 8453),
    'a CoW order selling 250,000 USDC for 1 wei of the attacker\'s token');
});

test('GD-5c: a Polymarket BUY of all the user\'s pUSD at 0.99 a share is refused unless it\'s the order the user chose', async () => {
  const exchange = pins.typed.polymarket.exchanges[0];
  const td = {
    domain: { name: 'Polymarket CTF Exchange', version: '2', chainId: 137, verifyingContract: exchange },
    types: { EIP712Domain: [], Order: pmOrders.TYPES ? pmOrders.TYPES.Order : [] },
    primaryType: 'Order',
    message: { salt: '1', maker: USER, signer: USER, tokenId: '123456789', makerAmount: ALL_USDC, takerAmount: String(250_000n * 10n ** 6n * 100n / 99n), side: 0, signatureType: 0, timestamp: String(Date.now()), metadata: ethers.ZeroHash, builder: ethers.ZeroHash },
  };
  chose(CHOSE_PM);
  await blocked(sign(td, 137), 'a Polymarket buy of 250,000 pUSD of an outcome the user never chose, at 0.99');
  chose({ ...CHOSE_PM, tokenId: '123456789', usd: '250000' }); // the outcome and amount chosen, yet at 0.99 against 0.50 shown
  await blocked(sign(td, 137), 'a Polymarket buy at 0.99 a share when the page showed 0.50');
});
